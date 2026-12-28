import type { Env } from '@/server/env.server.ts';
import type { RegistryManagementFixture } from '@/test/test-utils.ts';

import { runTest } from '@/test/runtime.ts';
import {
  createRegistryManagementFixture,
  seedPackageVersion,
  seedRegistryPackage,
  seedRegistryUser,
  seedRows,
} from '@/test/test-utils.ts';
import * as schema from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { Schema } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import {
  getAuditEventsHandler,
  getRegistryGuideConfigHandler,
  getRegistryManagementHandler,
  listManagementTokensHandler,
  updateNpmPassthroughSettingsHandler,
} from './operations.server.ts';
import { redactAuditPayload } from './redaction.server.ts';

const parseJsonObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const PassthroughAuditPayload = Schema.Struct({
  upstreams: Schema.Array(
    Schema.Struct({
      url: Schema.String,
      hasCredentials: Schema.optional(Schema.Boolean),
      credentials: Schema.optional(Schema.String),
    }),
  ),
});
const parsePassthroughAudit = Schema.decodeUnknownSync(
  Schema.fromJsonString(PassthroughAuditPayload),
);

type UpstreamDraft = {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  sortOrder: number;
  requestTimeoutMs: number;
  onError: 'stop' | 'continue';
};

function makeUpstream(overrides: Partial<UpstreamDraft> = {}): UpstreamDraft {
  return {
    id: 'private',
    name: 'Private mirror',
    url: 'https://build:secret@registry.example.com/custom',
    enabled: true,
    sortOrder: 10,
    requestTimeoutMs: 5000,
    onError: 'continue',
    ...overrides,
  };
}

type ServerFunctionMocks = {
  env: Partial<Env>;
  user: {
    id: string;
    email: string;
    displayName: string | null;
    role: 'admin' | 'member';
  };
};

const serverFunctionMocks: ServerFunctionMocks = {
  env: { NPM_REGISTRY_PUBLIC_URL: 'https://npm.tarlane.example.com' },
  user: {
    id: 'operator-a',
    email: 'operator@example.com',
    displayName: null,
    role: 'admin',
  },
};

describe('registry management snapshot function', () => {
  let fixture: RegistryManagementFixture;

  /**
   * Runs a handler as the signed-in user; a missing registry URL in the mocked environment means
   * the variable is absent, not the default test value.
   */
  const run = <A>(effect: Parameters<typeof runTest<A>>[0]) =>
    runTest(effect, {
      db: fixture.db,
      user: { ...serverFunctionMocks.user },
      env: { NPM_REGISTRY_PUBLIC_URL: '', ...serverFunctionMocks.env },
    });
  const getAuditEvents = (input: { data: unknown }) => run(getAuditEventsHandler(input.data));
  const getRegistryGuideConfig = () => run(getRegistryGuideConfigHandler());
  const getRegistryManagement = () => run(getRegistryManagementHandler());
  const updateNpmPassthroughSettings = (input: { data: unknown }) =>
    run(updateNpmPassthroughSettingsHandler(input.data));

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    serverFunctionMocks.env = { NPM_REGISTRY_PUBLIC_URL: 'https://npm.tarlane.example.com' };
    await seedRegistryUser(fixture.db);
    await seedRegistryPackage(fixture.db);
  });

  afterEach(() => {
    fixture.close();
    serverFunctionMocks.user.role = 'admin';
  });

  /**
   * Inserts audit rows with ascending timestamps for pagination and redaction tests.
   */
  async function seedAuditEvents(count: number, actorUserId: string | null = null) {
    await seedRows(
      fixture.db,
      'audit_logs',
      Array.from({ length: count }, (_, index) => ({
        id: `evt_page_${String(index).padStart(4, '0')}`,
        eventType: 'npm.package.deprecate',
        actorType: 'user' as const,
        actorLabel: 'someone@example.com',
        actorUserId,
        ipAddress: '203.0.113.10',
        userAgent: 'vitest',
        payloadJson: '{}',
        createdAt: 1000 + index,
      })),
    );
  }

  it('pages audit events newest first with a cursor and reports whether more remain', async () => {
    await seedAuditEvents(5);

    const first = await getAuditEvents({ data: { limit: 2 } });
    expect(first.events.map((event) => event.id)).toEqual(['evt_page_0004', 'evt_page_0003']);
    expect(first.hasMore).toBe(true);

    const last = first.events.at(-1);
    const second = await getAuditEvents({
      data: { limit: 2, before: { createdAt: last?.createdAt ?? 0, id: last?.id ?? '' } },
    });
    expect(second.events.map((event) => event.id)).toEqual(['evt_page_0002', 'evt_page_0001']);
    expect(second.hasMore).toBe(true);

    const tail = second.events.at(-1);
    const third = await getAuditEvents({
      data: { limit: 2, before: { createdAt: tail?.createdAt ?? 0, id: tail?.id ?? '' } },
    });
    expect(third.events.map((event) => event.id)).toEqual(['evt_page_0000']);
    expect(third.hasMore).toBe(false);
  });

  it('filters audit pages to the docker lane and pages within it', async () => {
    await runSql(
      fixture.db.batch(
        [
          {
            id: 'evt_d1',
            eventType: 'docker.manifest.put',
            actorType: 'user',
            payloadJson: '{}',
            createdAt: 10,
          },
          {
            id: 'evt_k1',
            eventType: 'dashboard.something',
            actorType: 'user',
            artifactKind: 'docker_image',
            payloadJson: '{}',
            createdAt: 20,
          },
          {
            id: 'evt_n1',
            eventType: 'npm.package.publish',
            actorType: 'user',
            artifactKind: 'npm_package',
            payloadJson: '{}',
            createdAt: 30,
          },
          {
            id: 'evt_n2',
            eventType: 'npm.package.publish',
            actorType: 'user',
            artifactKind: 'npm_package',
            payloadJson: '{}',
            createdAt: 40,
          },
          {
            id: 'evt_d2',
            eventType: 'docker.credential.create',
            actorType: 'user',
            payloadJson: '{}',
            createdAt: 5,
          },
        ].map((record) => fixture.db`INSERT INTO "audit_logs" ${fixture.db.insert(record)}`),
      ),
    );

    const first = await getAuditEvents({ data: { lane: 'docker', limit: 2 } });
    expect(first.events.map((event) => event.id)).toEqual(['evt_k1', 'evt_d1']);
    expect(first.hasMore).toBe(true);

    const second = await getAuditEvents({
      data: { lane: 'docker', limit: 2, before: { createdAt: 10, id: 'evt_d1' } },
    });
    expect(second.events.map((event) => event.id)).toEqual(['evt_d2']);
    expect(second.hasMore).toBe(false);

    const all = await getAuditEvents({ data: {} });
    expect(all.events).toHaveLength(5);
  });

  it('reports whether more audit events exist in the management snapshot', async () => {
    await seedAuditEvents(101);
    expect((await getRegistryManagement()).auditHasMore).toBe(true);
  });

  it('breaks ties between events with the same timestamp by id', async () => {
    await seedRows(
      fixture.db,
      'audit_logs',
      ['evt_a', 'evt_b', 'evt_c'].map((id) => ({
        id,
        eventType: 'npm.package.deprecate',
        actorType: 'user' as const,
        payloadJson: '{}',
        createdAt: 50,
      })),
    );

    const page = await getAuditEvents({
      data: { limit: 10, before: { createdAt: 50, id: 'evt_c' } },
    });
    expect(page.events.map((event) => event.id)).toEqual(['evt_b', 'evt_a']);
  });

  it('defaults to 100 events per page and rejects page sizes above 500', async () => {
    await seedAuditEvents(101);

    const page = await getAuditEvents({ data: {} });
    expect(page.events).toHaveLength(100);
    expect(page.hasMore).toBe(true);
    await expect(getAuditEvents({ data: { limit: 501 } })).rejects.toThrow(
      'Expected a value between 1 and 500',
    );
  });

  it('redacts ip and user agent on other actors events for members only', async () => {
    await seedAuditEvents(1, 'operator-a');
    await runSql(
      fixture.db`INSERT INTO "audit_logs" ${fixture.db.insert({
        id: 'evt_other',
        eventType: 'npm.package.deprecate',
        actorType: 'user',
        actorUserId: null,
        ipAddress: '198.51.100.7',
        userAgent: 'curl',
        payloadJson: '{}',
        createdAt: 5000,
      })}`,
    );

    serverFunctionMocks.user.role = 'member';
    const memberPage = await getAuditEvents({ data: {} });
    expect(memberPage.events.find((event) => event.id === 'evt_other')).toMatchObject({
      ipAddress: null,
      userAgent: null,
    });
    expect(memberPage.events.find((event) => event.id === 'evt_page_0000')).toMatchObject({
      ipAddress: '203.0.113.10',
      userAgent: 'vitest',
    });
    const snapshot = await getRegistryManagement();
    expect(snapshot.auditEvents.find((event) => event.id === 'evt_other')).toMatchObject({
      ipAddress: null,
      userAgent: null,
    });

    serverFunctionMocks.user.role = 'admin';
    const adminPage = await getAuditEvents({ data: {} });
    expect(adminPage.events.find((event) => event.id === 'evt_other')).toMatchObject({
      ipAddress: '198.51.100.7',
      userAgent: 'curl',
    });
  });

  it('includes audit event detail fields in the management snapshot', async () => {
    await runSql(
      fixture.db`INSERT INTO "audit_logs" ${fixture.db.insert({
        id: 'evt_audit_details',
        eventType: 'npm.package.deprecate',
        actorType: 'user',
        actorLabel: 'admin@example.com',
        targetType: 'artifact',
        targetId: '@acme/widget',
        artifactKind: 'npm_package',
        artifactName: '@acme/widget',
        artifactReference: '1.0.0',
        ipAddress: '203.0.113.10',
        userAgent: 'vitest',
        payloadJson: '{"message":"Use 2.x"}',
        createdAt: 200,
      })}`,
    );

    const snapshot = await getRegistryManagement();
    expect(snapshot.auditEvents[0]).toMatchObject({
      id: 'evt_audit_details',
      eventType: 'npm.package.deprecate',
      actorType: 'user',
      actor: 'admin@example.com',
      targetType: 'artifact',
      targetId: '@acme/widget',
      artifactKind: 'npm_package',
      packageName: '@acme/widget',
      version: '1.0.0',
      ipAddress: '203.0.113.10',
      userAgent: 'vitest',
      payloadJson: '{"message":"Use 2.x"}',
      createdAt: 200,
    });
  });

  it('renders missing registry URL config instead of crashing when the binding is absent', async () => {
    serverFunctionMocks.env = {};

    await expect(getRegistryGuideConfig()).resolves.toEqual({
      registryUrl: '',
      isRegistryUrlConfigured: false,
      passthrough: {
        enabled: false,
        minReleaseAgeSeconds: 0,
        upstreams: [
          {
            id: 'npmjs',
            name: 'npmjs',
            url: 'https://registry.npmjs.org/',
            hasCredentials: false,
            enabled: true,
            sortOrder: 100,
            requestTimeoutMs: 10_000,
            onError: 'stop',
            scopes: [],
          },
        ],
      },
    });
  });

  it('includes package source repository metadata in the management snapshot', async () => {
    await runSql(fixture.db`UPDATE "npm_packages" SET "repository_json" = ${'{"type":"git","url":"git+https://github.com/acme/widget.git"}'}
WHERE "npm_packages"."name" = ${'@acme/widget'}`);

    const snapshot = await getRegistryManagement();
    expect(snapshot.packageOperations[0]?.sourceRepository).toBe(
      'git+https://github.com/acme/widget.git',
    );
  });

  it('includes DB-backed passthrough settings in the registry guide config', async () => {
    const config = await getRegistryGuideConfig();
    expect(config).toMatchObject({
      registryUrl: 'https://npm.tarlane.example.com',
      passthrough: {
        enabled: false,
        minReleaseAgeSeconds: 0,
        upstreams: [
          {
            id: 'npmjs',
            name: 'npmjs',
            url: 'https://registry.npmjs.org/',
            enabled: true,
            sortOrder: 100,
            requestTimeoutMs: 10_000,
            onError: 'stop',
          },
        ],
      },
    });
  });

  it('updates passthrough settings and replaces ordered upstream registries', async () => {
    await updateNpmPassthroughSettings({
      data: {
        enabled: true,
        minReleaseAgeSeconds: 604_800,
        upstreams: [
          {
            id: 'private',
            name: 'Private mirror',
            url: 'https://npm.example.com/custom',
            enabled: true,
            sortOrder: 10,
            requestTimeoutMs: 5000,
            onError: 'continue',
          },
          {
            id: 'npmjs',
            name: 'npmjs',
            url: 'https://registry.npmjs.org/',
            enabled: true,
            sortOrder: 100,
            requestTimeoutMs: 10_000,
            onError: 'stop',
          },
        ],
      },
    });

    const config = await getRegistryGuideConfig();
    expect(config.passthrough.enabled).toBe(true);
    expect(config.passthrough.minReleaseAgeSeconds).toBe(604_800);
    expect(config.passthrough.upstreams.map((upstream) => upstream.id)).toEqual([
      'private',
      'npmjs',
    ]);
    expect(config.passthrough.upstreams[0]).toMatchObject({
      url: 'https://npm.example.com/custom/',
      sortOrder: 10,
      onError: 'continue',
    });
  });

  it('rejects unsafe passthrough upstream registry URLs', async () => {
    const baseUpstream = {
      id: 'private',
      name: 'Private mirror',
      enabled: true,
      sortOrder: 10,
      requestTimeoutMs: 5000,
      onError: 'continue' as const,
    };

    await Promise.all(
      [
        'http://registry.example.test/',
        'https://127.0.0.1/',
        'https://10.0.0.10/',
        'https://[::1]/',
        'https://localhost/',
        'https://registry.local/',
        'https://registry.internal/',
        'https://nas.lan/',
        'https://intranet/',
      ].map((url) =>
        expect(
          updateNpmPassthroughSettings({
            data: {
              enabled: true,
              minReleaseAgeSeconds: 0,
              upstreams: [{ ...baseUpstream, url }],
            },
          }),
        ).rejects.toThrow(/Upstream registry URL/u),
      ),
    );
  });

  it('returns canonical audit event names in the management snapshot', async () => {
    await runSql(
      fixture.db.batch(
        [
          {
            id: 'evt_token_create',
            eventType: 'npm.token.create',
            actorType: 'user',
            actorLabel: 'admin@example.com',
            targetType: 'token',
            targetId: 'token-a',
            payloadJson: '{}',
            createdAt: 201,
          },
          {
            id: 'evt_user_update',
            eventType: 'user.update',
            actorType: 'user',
            actorLabel: 'admin@example.com',
            targetType: 'user',
            targetId: 'user-a',
            payloadJson: '{}',
            createdAt: 202,
          },
          {
            id: 'evt_visibility',
            eventType: 'npm.package.visibility.changed',
            actorType: 'user',
            actorLabel: 'admin@example.com',
            targetType: 'artifact',
            targetId: '@acme/widget',
            artifactKind: 'npm_package',
            artifactName: '@acme/widget',
            payloadJson: '{}',
            createdAt: 203,
          },
          {
            id: 'evt_dist_tag_set',
            eventType: 'npm.package.dist_tag.set',
            actorType: 'user',
            actorLabel: 'admin@example.com',
            targetType: 'artifact',
            targetId: '@acme/widget',
            artifactKind: 'npm_package',
            artifactName: '@acme/widget',
            payloadJson: '{}',
            createdAt: 204,
          },
        ].map((record) => fixture.db`INSERT INTO "audit_logs" ${fixture.db.insert(record)}`),
      ),
    );

    const snapshot = await getRegistryManagement();
    expect(snapshot.auditEvents.map((event) => event.eventType)).toEqual([
      'npm.package.dist_tag.set',
      'npm.package.visibility.changed',
      'user.update',
      'npm.token.create',
    ]);
  });

  it('limits management snapshot dist-tag and version queries to selected packages', async () => {
    await seedPackageVersion(fixture.db, '1.0.0');
    await runSql(
      fixture.db`INSERT INTO "npm_dist_tags" ${fixture.db.insert({
        packageName: '@acme/widget',
        tag: 'latest',
        version: '1.0.0',
      })}`,
    );

    await getRegistryManagement();

    const tagQuery = fixture.sqlStatements.find((statement) =>
      statement.toLowerCase().includes('from "npm_dist_tags"'),
    );
    const versionQuery = fixture.sqlStatements.find((statement) =>
      statement.toLowerCase().includes('from "npm_package_versions"'),
    );

    expect(tagQuery?.toLowerCase()).toMatch(/\bwhere\b/u);
    expect(tagQuery?.toLowerCase()).toContain(' in ');
    expect(versionQuery?.toLowerCase()).toMatch(/\bwhere\b/u);
    expect(versionQuery?.toLowerCase()).toContain(' in ');
  });

  const saveUpstreams = (upstreams: ReadonlyArray<UpstreamDraft>) =>
    updateNpmPassthroughSettings({ data: { enabled: true, minReleaseAgeSeconds: 0, upstreams } });
  const storedPrivateUrl = async () =>
    (
      await runSql(
        Sql.readFirst(
          schema.npmUpstreamRegistries,
          fixture.db`SELECT *
FROM "npm_upstream_registries"
WHERE "npm_upstream_registries"."id" = ${'private'}`,
        ),
      )
    )?.url;
  const assertLegacyRedactedForRole = async (role: 'admin' | 'member') => {
    serverFunctionMocks.user.role = role;
    const page = await getAuditEvents({ data: {} });
    const snapshot = await getRegistryManagement();
    for (const read of [page, snapshot]) {
      const text = JSON.stringify(read);
      expect(text).not.toContain('secret');
      expect(text).not.toContain('build');
      expect(text).not.toContain('ss@hooks');
    }

    const byId = new Map(page.events.map((event) => [event.id, event.payloadJson]));
    expect(parseJsonObject(byId.get('evt_legacy_other') ?? '{}')).toEqual({
      note: 'moved to https://***@hooks.example.com/x',
      nested: [{ to: 'git+https://***@git.example.com/r' }],
    });
    expect(byId.get('evt_legacy_text')).toBe(JSON.stringify('see https://***@x.example.com/'));
  };

  describe('upstream credentials', () => {
    it('stores credentials for proxying but shows members only the redacted URL', async () => {
      await saveUpstreams([makeUpstream()]);

      expect(await storedPrivateUrl()).toBe('https://build:secret@registry.example.com/custom/');
      expect((await getRegistryGuideConfig()).passthrough.upstreams).toMatchObject([
        { id: 'private', url: 'https://***@registry.example.com/custom/', hasCredentials: true },
      ]);
      serverFunctionMocks.user.role = 'member';
      const config = await getRegistryGuideConfig();
      // Members see the origin only: a path can hold a token too.
      expect(config.passthrough.upstreams).toMatchObject([
        { id: 'private', url: 'https://***@registry.example.com/…', hasCredentials: true },
      ]);
      expect(JSON.stringify(config)).not.toContain('secret');
      expect(JSON.stringify(config)).not.toContain('build');
    });

    it('keeps credentials out of the audit payload and every audit read', async () => {
      await saveUpstreams([makeUpstream()]);

      const row = await runSql(
        Sql.readFirst(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"
WHERE "audit_logs"."event_type" = ${'npm.passthrough.update'}`,
        ),
      );
      expect(row?.payloadJson).not.toContain('secret');
      expect(
        parsePassthroughAudit(row?.payloadJson ?? '{"upstreams":[]}').upstreams[0],
      ).toMatchObject({
        url: 'https://***@registry.example.com/custom/',
        hasCredentials: true,
        credentials: 'replaced',
      });
      serverFunctionMocks.user.role = 'member';
      expect(JSON.stringify(await getAuditEvents({ data: {} }))).not.toContain('secret');
      expect(JSON.stringify(await getRegistryManagement())).not.toContain('secret');
    });

    it('keeps the stored credentials when the redacted URL is submitted unchanged', async () => {
      await saveUpstreams([makeUpstream()]);
      const shown = (await getRegistryGuideConfig()).passthrough.upstreams[0];
      await saveUpstreams([makeUpstream({ url: shown?.url ?? '', name: 'Renamed' })]);

      expect(await storedPrivateUrl()).toBe('https://build:secret@registry.example.com/custom/');
      const rows = await runSql(
        Sql.readRows(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"
WHERE "audit_logs"."event_type" = ${'npm.passthrough.update'}`,
        ),
      );
      expect(
        rows
          .map((row) => parsePassthroughAudit(row.payloadJson).upstreams[0]?.credentials ?? '')
          .toSorted((left, right) => left.localeCompare(right)),
      ).toEqual(['kept', 'replaced']);
    });

    it('replaces the credentials when a new URL with credentials is entered', async () => {
      await saveUpstreams([makeUpstream()]);

      await saveUpstreams([
        makeUpstream({ url: 'https://other:token@registry.example.com/custom' }),
      ]);

      expect(await storedPrivateUrl()).toBe('https://other:token@registry.example.com/custom/');
    });

    it('removes the credentials when the URL is submitted without user information', async () => {
      await saveUpstreams([makeUpstream()]);

      await saveUpstreams([makeUpstream({ url: 'https://registry.example.com/custom' })]);

      expect(await storedPrivateUrl()).toBe('https://registry.example.com/custom/');
      expect((await getRegistryGuideConfig()).passthrough.upstreams[0]).toMatchObject({
        hasCredentials: false,
      });
    });

    it('refuses the redacted URL for another host or an upstream without stored credentials', async () => {
      await saveUpstreams([makeUpstream()]);
      await expect(
        saveUpstreams([makeUpstream({ url: 'https://***@evil.example.com/custom' })]),
      ).rejects.toThrow(/hidden credentials/u);
      await expect(
        saveUpstreams([
          makeUpstream({ id: 'fresh', url: 'https://***@registry.example.com/custom' }),
        ]),
      ).rejects.toThrow(/hidden credentials/u);
      expect(await storedPrivateUrl()).toBe('https://build:secret@registry.example.com/custom/');
    });

    it.each([
      ['another port', 'https://***@registry.example.com:8443/custom'],
      ['a trailing-dot host', 'https://***@registry.example.com./custom'],
      ['another scheme', 'http://***@registry.example.com/custom'],
    ])('refuses the redacted URL for %s', async (_name, url) => {
      await saveUpstreams([makeUpstream()]);

      await expect(saveUpstreams([makeUpstream({ url })])).rejects.toThrow(
        /hidden credentials|must use https/u,
      );
      expect(await storedPrivateUrl()).toBe('https://build:secret@registry.example.com/custom/');
    });

    it('keeps the stored credentials for the same host in upper case or with the default port', async () => {
      await saveUpstreams([makeUpstream()]);

      await saveUpstreams([makeUpstream({ url: 'https://***@REGISTRY.Example.COM/custom' })]);
      expect(await storedPrivateUrl()).toBe('https://build:secret@registry.example.com/custom/');
      await saveUpstreams([makeUpstream({ url: 'https://***@registry.example.com:443/custom' })]);
      expect(await storedPrivateUrl()).toBe('https://build:secret@registry.example.com/custom/');
    });

    it('hides upstream paths, which can hold a token, from members in the guide and the audit log', async () => {
      await saveUpstreams([makeUpstream({ url: 'https://npm.fury.io/tok3n-in-path/' })]);

      expect((await getRegistryGuideConfig()).passthrough.upstreams[0]?.url).toBe(
        'https://npm.fury.io/tok3n-in-path/',
      );
      expect(JSON.stringify(await getAuditEvents({ data: {} }))).toContain('tok3n-in-path');
      serverFunctionMocks.user.role = 'member';
      const config = await getRegistryGuideConfig();
      expect(config.passthrough.upstreams[0]).toMatchObject({
        url: 'https://npm.fury.io/…',
        hasCredentials: false,
      });
      const events = await getAuditEvents({ data: {} });
      expect(
        parsePassthroughAudit(events.events[0]?.payloadJson ?? '{"upstreams":[]}').upstreams[0]
          ?.url,
      ).toBe('https://npm.fury.io/…');
      for (const read of [config, events, await getRegistryManagement()]) {
        expect(JSON.stringify(read)).not.toContain('tok3n-in-path');
      }
    });

    it('redacts credentials in audit rows written before redaction on write, for every reader', async () => {
      await runSql(
        fixture.db.batch(
          [
            {
              id: 'evt_legacy_passthrough',
              eventType: 'npm.passthrough.update',
              actorType: 'user',
              actorLabel: 'operator@example.com',
              actorUserId: 'operator-a',
              targetType: 'registry',
              targetId: 'npm-passthrough',
              payloadJson: JSON.stringify({
                enabled: true,
                upstreams: [
                  { id: 'private', url: 'https://build:secret@registry.example.com/custom/' },
                ],
              }),
              createdAt: 2000,
            },
            {
              id: 'evt_legacy_other',
              eventType: 'registry.hook.update',
              actorType: 'user',
              actorLabel: 'operator@example.com',
              actorUserId: 'operator-a',
              payloadJson: JSON.stringify({
                note: 'moved to https://ci:p@ss@hooks.example.com/x',
                nested: [{ to: 'git+https://u:secret@git.example.com/r' }],
              }),
              createdAt: 2001,
            },
            {
              id: 'evt_legacy_text',
              eventType: 'registry.hook.update',
              actorType: 'user',
              actorLabel: 'operator@example.com',
              actorUserId: 'operator-a',
              payloadJson: JSON.stringify('see https://u:secret@x.example.com/'),
              createdAt: 2002,
            },
          ].map((record) => fixture.db`INSERT INTO "audit_logs" ${fixture.db.insert(record)}`),
        ),
      );

      await assertLegacyRedactedForRole('admin');
      await assertLegacyRedactedForRole('member');

      const stored = await runSql(
        Sql.readFirst(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"
WHERE "audit_logs"."id" = ${'evt_legacy_passthrough'}`,
        ),
      );
      // The row itself is not rewritten.
      expect(stored?.payloadJson).toContain('build:secret@');
    });
  });

  describe('d1 bound parameter limit', () => {
    it.each([10, 11, 25])('saves %i upstream registries in one atomic batch', async (count) => {
      const upstreams = Array.from({ length: count }, (_, index) => ({
        id: `mirror-${index}`,
        name: `Mirror ${index}`,
        url: `https://mirror-${index}.example.com/`,
        enabled: true,
        sortOrder: index,
        requestTimeoutMs: 5000,
        onError: 'stop' as const,
      }));
      await updateNpmPassthroughSettings({
        data: { enabled: true, minReleaseAgeSeconds: 0, upstreams },
      });

      expect((await getRegistryGuideConfig()).passthrough.upstreams).toHaveLength(count);
      expect(
        await runSql(
          Sql.readRows(
            schema.auditLogs,
            fixture.db`SELECT *
FROM "audit_logs"`,
          ),
        ),
      ).toHaveLength(1);
    });

    it.each([100, 101])(
      'lists the grants of %i tokens in the management snapshot',
      async (count) => {
        await seedRows(
          fixture.db,
          'npm_tokens',
          Array.from({ length: count }, (_, index) => ({
            id: `tok_${String(index).padStart(3, '0')}`,
            name: `token ${index}`,
            tokenPrefix: `p${index}`,
            tokenHash: `hash-${index}`,
            tokenMask: 'npm_***',
            ownerUserId: 'operator-a',
            kind: 'automation' as const,
            createdAt: 100 + index,
            updatedAt: 100 + index,
          })),
        );
        await seedRows(
          fixture.db,
          'npm_token_scopes',
          Array.from({ length: count }, (_, index) => ({
            tokenId: `tok_${String(index).padStart(3, '0')}`,
            entity: 'package',
            action: 'read',
            target: '*',
            createdAt: 100,
          })),
        );

        const snapshot = await getRegistryManagement();
        expect(snapshot.tokens).toHaveLength(100);
        expect(snapshot.tokensHasMore).toBe(count > 100);
        expect(snapshot.tokens.every((token) => token.grants.length === 1)).toBe(true);
      },
    );

    it('paginates management tokens and filters by active status and owner', async () => {
      await seedRegistryUser(fixture.db, {
        id: 'member-flood',
        email: 'flood@example.com',
        role: 'member',
      });
      await seedRows(fixture.db, 'npm_tokens', [
        {
          id: 'tok_admin_active',
          name: 'Admin release token',
          tokenPrefix: 'padm',
          tokenHash: 'hash-admin',
          tokenMask: 'npm_adm',
          ownerUserId: 'operator-a',
          kind: 'admin' as const,
          revokedAt: null,
          createdAt: 50,
          updatedAt: 50,
        },
        ...Array.from({ length: 105 }, (_, index) => ({
          id: `tok_flood_${String(index).padStart(3, '0')}`,
          name: `Flood ${index}`,
          tokenPrefix: `pfl${index}`,
          tokenHash: `hash-flood-${index}`,
          tokenMask: 'npm_fld',
          ownerUserId: 'member-flood',
          kind: 'automation' as const,
          revokedAt: 500,
          createdAt: 100 + index,
          updatedAt: 100 + index,
        })),
      ]);

      // Page 1 returns 100 newest tokens and flags hasMore.
      const page1 = await run(listManagementTokensHandler({ limit: 100 }));
      expect(page1.tokens).toHaveLength(100);
      expect(page1.hasMore).toBe(true);
      const lastPage1 = page1.tokens.at(-1);
      expect(lastPage1).toBeDefined();

      // Page 2 reaches the admin's older token via keyset pagination.
      const page2 = await run(
        listManagementTokensHandler({
          limit: 100,
          before: { createdAt: lastPage1!.createdAt, id: lastPage1!.id },
        }),
      );
      expect(page2.hasMore).toBe(false);
      expect(page2.tokens.some((token) => token.id === 'tok_admin_active')).toBe(true);

      // Active-only filter excludes the 105 revoked flood tokens immediately.
      const activeOnly = await run(listManagementTokensHandler({ activeOnly: true }));
      expect(activeOnly.tokens.map((token) => token.id)).toEqual(['tok_admin_active']);
      expect(activeOnly.hasMore).toBe(false);

      // Owner filter returns only the specified user's tokens.
      const adminOwned = await run(listManagementTokensHandler({ ownerUserId: 'operator-a' }));
      expect(adminOwned.tokens.map((token) => token.id)).toEqual(['tok_admin_active']);

      // Overview snapshot excludes revoked tokens so revoked floods cannot hide active tokens.
      const overview = await run(getRegistryManagementHandler('overview'));
      expect(overview.tokens.map((token) => token.id)).toEqual(['tok_admin_active']);
    });

    it('redacts large scheme-character audit payloads in linear time without ReDoS', () => {
      const longSchemeRun = 'a'.repeat(200_000);
      const payloadNoUrl = JSON.stringify({ message: longSchemeRun });
      const payloadWithTrailingUrl = JSON.stringify({
        message: `${longSchemeRun} https://user:secret@registry.example.com/pkg`,
      });

      const start = performance.now();
      const unchanged = redactAuditPayload('npm.package.deprecate', payloadNoUrl, true);
      const redacted = redactAuditPayload('npm.package.deprecate', payloadWithTrailingUrl, true);
      const elapsedMs = performance.now() - start;

      expect(unchanged).toBe(payloadNoUrl);
      expect(redacted).toContain('https://***@registry.example.com/pkg');
      expect(redacted).not.toContain('secret');
      expect(elapsedMs).toBeLessThan(250);
    });
  });
});

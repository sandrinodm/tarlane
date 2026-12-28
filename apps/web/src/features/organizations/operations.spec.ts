import type { WebServices } from '@/server/runtime/layer.server.ts';
import type { CookieJar } from '@/server/runtime/request.server.ts';
import type { HandlerError } from '@/server/runtime/thrown.server.ts';
import type { TestServicesRuntime } from '@/test/runtime.ts';
import type { RegistryManagementFixture } from '@/test/test-utils.ts';

import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { RecordedHeaders } from '@/server/runtime/request.server.ts';
import { toThrown } from '@/server/runtime/thrown.server.ts';
import { makeTestServicesRuntime, runTest } from '@/test/runtime.ts';
import { createRegistryManagementFixture, seedRegistryUser } from '@/test/test-utils.ts';
import * as schema from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { Effect, Exit, Schema } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import {
  archiveOrganizationHandler,
  createOrganizationHandler,
  CreateOrganizationSchema,
  getOrganizationDetailHandler,
  getOrganizationManagementHandler,
  OrganizationDetailSchema,
  restoreOrganizationHandler,
  updateOrganizationHandler,
  UpdateOrganizationSchema,
} from './operations.server.ts';

const parseJsonObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

function decodeSchema<S extends Schema.Decoder<unknown>>(schemaToRun: S, input: unknown) {
  return Schema.decodeUnknownSync(schemaToRun)(input);
}

const operator = {
  id: 'operator-a',
  email: 'operator@example.com',
  displayName: null,
  role: 'admin' as const,
};
const member = {
  id: 'member-a',
  email: 'member@example.com',
  displayName: null,
  role: 'member' as const,
};
const adminRequired = 'This action requires an administrator. Ask an admin to change your role.';

describe('npm organization management functions', () => {
  let fixture: RegistryManagementFixture;
  let runtime: TestServicesRuntime;
  let user: typeof operator | typeof member | null = operator;
  const env = { NPM_REGISTRY_PUBLIC_URL: 'https://npm.tarlane.example.com' };
  /**
   * Runs a handler as the current user on services shared by every call of the test, so generated
   * ids keep counting up across calls.
   */
  const run = async <A>(
    effect: Effect.Effect<A, HandlerError, WebServices | CookieJar | RecordedHeaders>,
    as: typeof user = user,
  ): Promise<A> => {
    const exit = await runtime.runPromiseExit(
      effect.pipe(Effect.provide(CurrentUser.layerTest(as))),
    );
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }

    throw toThrown(exit.cause);
  };
  /**
   * Runs a handler and returns its value with the cache-control header it set.
   */
  const withCacheControl = <A, E extends HandlerError>(
    effect: Effect.Effect<A, E, WebServices | RecordedHeaders>,
  ) =>
    run(
      Effect.gen(function* () {
        const value = yield* effect;
        return { value, cacheControl: (yield* RecordedHeaders).headers.get('cache-control') };
      }),
    );
  const auditCount = () =>
    fixture.sqliteDb.prepare('SELECT count(*) AS n FROM audit_logs').get()?.n;
  const getOrganizationManagement = () => run(getOrganizationManagementHandler());
  const getOrganizationDetail = (input: { data: unknown }) =>
    run(getOrganizationDetailHandler(input.data));
  const createOrganization = (input: { data: unknown }) =>
    run(createOrganizationHandler(input.data));
  const updateOrganization = (input: { data: unknown }) =>
    run(updateOrganizationHandler(input.data));
  const archiveOrganization = (input: { data: unknown }) =>
    run(archiveOrganizationHandler(input.data));
  const restoreOrganization = (input: { data: unknown }) =>
    run(restoreOrganizationHandler(input.data));

  beforeEach(async () => {
    user = operator;
    fixture = createRegistryManagementFixture();
    runtime = makeTestServicesRuntime({ db: fixture.db, env });
    await seedRegistryUser(fixture.db, { id: 'operator-a', email: 'operator@example.com' });
  });

  afterEach(async () => {
    await runtime.dispose();
    fixture.close();
  });

  it('creates an organization, backfills matching scoped packages, and returns overview metrics', async () => {
    await runSql(
      fixture.db`INSERT INTO "npm_packages" ${fixture.db.insert({
        name: '@acme/widget',
        normalizedName: '@acme/widget',
        scope: '@acme',
        visibility: 'private',
        updatedAt: 100,
      })}`,
    );
    await runSql(
      fixture.db`INSERT INTO "npm_packages" ${fixture.db.insert({
        name: '@other/widget',
        normalizedName: '@other/widget',
        scope: '@other',
        visibility: 'private',
        updatedAt: 101,
      })}`,
    );
    await runSql(
      fixture.db`INSERT INTO "npm_packages" ${fixture.db.insert({
        name: 'unscoped-widget',
        normalizedName: 'unscoped-widget',
        scope: null,
        visibility: 'private',
        updatedAt: 102,
      })}`,
    );

    const created = await createOrganization({
      data: {
        slug: ' Acme ',
        displayName: ' Acme Packages ',
        description: ' Shared packages ',
      },
    });
    const packageRow = await runSql(
      Sql.first(
        { organizationId: schema.packages.fields.organizationId },
        fixture.db`SELECT "npm_packages"."organization_id" AS "organizationId"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${'@acme/widget'}`,
      ),
    );
    const snapshot = await getOrganizationManagement();

    expect(created.id).toMatch(/^org_[A-Za-z0-9]{21}$/);
    expect(packageRow).toEqual({ organizationId: created.id });
    expect(snapshot.metrics).toEqual({
      organizationCount: 1,
      activeOrganizationCount: 1,
      organizationPackageCount: 1,
      unownedPackageCount: 1,
    });
    expect(snapshot.organizations[0]).toMatchObject({
      id: created.id,
      slug: 'acme',
      scope: '@acme',
      displayName: 'Acme Packages',
      description: 'Shared packages',
      status: 'active',
      packageCount: 1,
      latestPackageUpdatedAt: 100,
    });
  });

  it('loads organization detail with owned packages and registry commands', async () => {
    const created = await createOrganization({
      data: { slug: 'tools', displayName: '', description: '' },
    });
    await runSql(
      fixture.db`INSERT INTO "npm_packages" ${fixture.db.insert({
        name: '@tools/cli',
        normalizedName: '@tools/cli',
        scope: '@tools',
        organizationId: created.id,
        visibility: 'public',
        description: 'Tools CLI',
        updatedAt: 200,
      })}`,
    );

    const detail = await getOrganizationDetail({ data: { slug: 'tools' } });
    expect(detail.organization).toMatchObject({
      id: created.id,
      slug: 'tools',
      scope: '@tools',
      displayName: 'tools',
    });
    expect(detail.packages).toEqual([
      {
        name: '@tools/cli',
        scope: '@tools',
        visibility: 'public',
        description: 'Tools CLI',
        latestVersion: null,
        updatedAt: 200,
      },
    ]);
    expect(detail.commands).toEqual({
      registryConfig: 'npm config set @tools:registry https://npm.tarlane.example.com',
      init: 'npm init --scope=tools',
      publishPublic: 'npm publish --access public',
    });
  });

  it('updates metadata and archives then restores an organization with audit events', async () => {
    const created = await createOrganization({
      data: { slug: 'ops', displayName: 'Ops', description: '' },
    });
    await updateOrganization({
      data: {
        organizationId: created.id,
        displayName: 'Operations',
        description: 'Operational packages',
      },
    });
    await archiveOrganization({ data: { organizationId: created.id } });
    let detail = await getOrganizationDetail({ data: { slug: 'ops' } });
    expect(detail.organization).toMatchObject({
      displayName: 'Operations',
      description: 'Operational packages',
      status: 'archived',
    });

    await restoreOrganization({ data: { organizationId: created.id } });
    detail = await getOrganizationDetail({ data: { slug: 'ops' } });
    const auditEvents = await runSql(
      Sql.rows(
        { eventType: schema.auditLogs.fields.eventType },
        fixture.db`SELECT "audit_logs"."event_type" AS "eventType"
FROM "audit_logs"`,
      ),
    );

    expect(detail.organization.status).toBe('active');
    expect(auditEvents.map((event) => event.eventType).toSorted()).toEqual([
      'npm.organization.archive',
      'npm.organization.create',
      'npm.organization.restore',
      'npm.organization.update',
    ]);
  });

  it('revokes sessions of workloads holding grants on the organization when archiving it', async () => {
    const created = await createOrganization({
      data: { slug: 'ops', displayName: 'Ops', description: '' },
    });
    const expiresAt = Math.floor(Date.now() / 1000) + 900;
    const workloadIds = ['wl_org', 'wl_other'];
    await runSql(
      fixture.db`INSERT INTO "workloads" ${fixture.db.insert(
        Sql.nonEmpty(
          workloadIds.map((id) => ({
            id,
            name: id,
            provider: 'vercel' as const,
            claimsJson: '{}',
            subjectOwnerId: 'team_a',
            subjectId: `prj_${id.replace('_', '')}`,
            audience: 'npm:registry.example.com',
          })),
        ),
      )}`,
    );
    await runSql(
      fixture.db`INSERT INTO "npm_tokens" ${fixture.db.insert(
        Sql.nonEmpty(
          workloadIds.map((id) => ({
            id: `tok_${id}`,
            name: `session ${id}`,
            tokenPrefix: `prefix-${id}`,
            tokenHash: `hash-${id}`,
            tokenMask: 'mask',
            ownerUserId: null,
            kind: 'oidc_session' as const,
            readonly: 1,
            expiresAt,
          })),
        ),
      )}`,
    );
    await runSql(
      fixture.db`INSERT INTO "npm_oidc_sessions" ${fixture.db.insert(
        Sql.nonEmpty(
          workloadIds.map((id) => ({
            tokenId: `tok_${id}`,
            kind: 'install' as const,
            provider: 'vercel' as const,
            providerSubjectHash: 'subject-hash',
            repository: 'acme/widget',
            expiresAt,
          })),
        ),
      )}`,
    );
    await runSql(
      fixture.db`INSERT INTO "npm_oidc_session_workloads" ${fixture.db.insert(Sql.nonEmpty(workloadIds.map((id) => ({ tokenId: `tok_${id}`, workloadId: id }))))}`,
    );

    await runSql(
      fixture.db`INSERT INTO "npm_workload_grants" ${fixture.db.insert({
        id: 'wg_org',
        workloadId: 'wl_org',
        organizationId: created.id,
        permission: 'read',
      })}`,
    );

    await archiveOrganization({ data: { organizationId: created.id } });

    const rows = await runSql(
      Sql.rows(
        { id: schema.tokens.fields.id, revokedAt: schema.tokens.fields.revokedAt },
        fixture.db`SELECT "npm_tokens"."id", "npm_tokens"."revoked_at" AS "revokedAt"
FROM "npm_tokens"`,
      ),
    );
    expect(Object.fromEntries(rows.map((row) => [row.id, row.revokedAt !== null]))).toEqual({
      tok_wl_org: true,
      tok_wl_other: false,
    });
  });

  it('rejects over-long organization display names and descriptions', async () => {
    await expect(
      createOrganization({ data: { slug: 'caps', displayName: 'n'.repeat(121), description: '' } }),
    ).rejects.toThrow('Display name must be at most 120 characters.');
    await expect(
      createOrganization({ data: { slug: 'caps', displayName: '', description: 'd'.repeat(501) } }),
    ).rejects.toThrow('Description must be at most 500 characters.');
  });

  it('stores no organization when its audit event cannot be written', async () => {
    fixture.sqliteDb.exec(
      "CREATE TRIGGER fail_audit BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT, 'audit'); END",
    );
    const data = { slug: 'acme', displayName: '', description: '' };
    await expect(createOrganization({ data })).rejects.toThrow('Reference: unavailable');
    expect(fixture.sqliteDb.prepare('SELECT id FROM npm_organizations').all()).toEqual([]);

    fixture.sqliteDb.exec('DROP TRIGGER fail_audit');
    await expect(createOrganization({ data })).resolves.toHaveProperty('id');
  });

  it('explains the slug conflict to the slower of two identical requests', async () => {
    const data = { slug: 'acme', displayName: '', description: '' };
    const results = await Promise.allSettled([
      createOrganization({ data }),
      createOrganization({ data }),
    ]);
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [String(result.reason)] : [],
    );
    expect(failures).toEqual([expect.stringMatching(/organization slug already exists/u)]);
  });

  it('audits nothing when an update, archive or restore changes nothing', async () => {
    const { id: organizationId } = await createOrganization({
      data: { slug: 'ops', displayName: 'Ops', description: 'Tools' },
    });
    await restoreOrganization({ data: { organizationId } });
    await updateOrganization({
      data: { organizationId, displayName: 'Ops', description: 'Tools' },
    });
    expect(auditCount()).toBe(1);

    await archiveOrganization({ data: { organizationId } });
    await archiveOrganization({ data: { organizationId } });
    expect(auditCount()).toBe(2);
  });

  it('rejects invalid and duplicate slugs', async () => {
    await createOrganization({ data: { slug: 'valid', displayName: '', description: '' } });

    await expect(
      createOrganization({ data: { slug: '.invalid', displayName: '', description: '' } }),
    ).rejects.toThrow(/invalid npm organization slug/u);
    await expect(
      createOrganization({ data: { slug: '@invalid', displayName: '', description: '' } }),
    ).rejects.toThrow(/invalid npm organization slug/u);
    await expect(
      createOrganization({ data: { slug: 'bad scope', displayName: '', description: '' } }),
    ).rejects.toThrow(/invalid npm organization slug/u);
    await expect(
      createOrganization({ data: { slug: 'valid', displayName: '', description: '' } }),
    ).rejects.toThrow(/organization slug already exists/u);
  });

  describe('access and input checks', () => {
    it('lets members read organizations but sets the private no-store header', async () => {
      user = member;
      await seedRegistryUser(fixture.db, member);
      await run(
        createOrganizationHandler({ slug: 'ops', displayName: '', description: '' }),
        operator,
      );

      const overview = await withCacheControl(getOrganizationManagementHandler());
      const detail = await withCacheControl(getOrganizationDetailHandler({ slug: 'ops' }));

      expect(overview.cacheControl).toBe('private, no-store');
      expect(overview.value.metrics.organizationCount).toBe(1);
      expect(detail.cacheControl).toBe('private, no-store');
      expect(detail.value.organization.slug).toBe('ops');
    });

    it('rejects members from every mutation before any query runs', async () => {
      user = member;
      await seedRegistryUser(fixture.db, member);
      const before = fixture.sqlStatements.length;

      await expect(
        createOrganization({ data: { slug: 'ops', displayName: '', description: '' } }),
      ).rejects.toThrow(adminRequired);
      await expect(
        updateOrganization({
          data: { organizationId: 'org_x', displayName: 'Ops', description: '' },
        }),
      ).rejects.toThrow(adminRequired);
      await expect(archiveOrganization({ data: { organizationId: 'org_x' } })).rejects.toThrow(
        adminRequired,
      );
      await expect(restoreOrganization({ data: { organizationId: 'org_x' } })).rejects.toThrow(
        adminRequired,
      );

      expect(fixture.sqlStatements.slice(before)).toEqual([]);
    });

    it('sends anonymous requests to the login page before any query runs', async () => {
      user = null;
      const before = fixture.sqlStatements.length;

      await expect(getOrganizationManagement()).rejects.toMatchObject({
        options: { to: '/login' },
      });
      await expect(getOrganizationDetail({ data: { slug: 'ops' } })).rejects.toMatchObject({
        options: { to: '/login' },
      });
      await expect(
        createOrganization({ data: { slug: 'ops', displayName: '', description: '' } }),
      ).rejects.toMatchObject({ options: { to: '/login' } });
      await expect(
        archiveOrganization({ data: { organizationId: 'org_x' } }),
      ).rejects.toMatchObject({
        options: { to: '/login' },
      });

      expect(fixture.sqlStatements.slice(before)).toEqual([]);
    });

    it('validates input before checking who is asking', async () => {
      user = null;

      await expect(
        createOrganization({ data: { slug: '.invalid', displayName: '', description: '' } }),
      ).rejects.toThrow(/invalid npm organization slug/u);
      await expect(archiveOrganization({ data: {} })).rejects.toThrow('organizationId');
    });

    it('reports missing organizations with the existing messages', async () => {
      await expect(getOrganizationDetail({ data: { slug: 'ghost' } })).rejects.toThrow(
        'organization was not found',
      );
      await expect(
        updateOrganization({
          data: { organizationId: 'org_ghost', displayName: 'Ghost', description: '' },
        }),
      ).rejects.toThrow('organization was not found');
      await expect(archiveOrganization({ data: { organizationId: 'org_ghost' } })).rejects.toThrow(
        'organization was not found',
      );
      await expect(restoreOrganization({ data: { organizationId: 'org_ghost' } })).rejects.toThrow(
        'organization was not found',
      );
      expect(
        await runSql(
          Sql.readRows(
            schema.auditLogs,
            fixture.db`SELECT *
FROM "audit_logs"`,
          ),
        ),
      ).toEqual([]);
    });

    it('falls back to the local registry URL in setup commands when none is configured', async () => {
      await createOrganization({ data: { slug: 'tools', displayName: '', description: '' } });
      expect(
        (
          await runTest(getOrganizationDetailHandler({ slug: 'tools' }), {
            db: fixture.db,
            user: operator,
            env: { NPM_REGISTRY_PUBLIC_URL: '' },
          })
        ).commands.registryConfig,
      ).toBe('npm config set @tools:registry http://127.0.0.1:8787');
      expect(
        (
          await runTest(getOrganizationDetailHandler({ slug: 'tools' }), {
            db: fixture.db,
            user: operator,
            env: { NPM_REGISTRY_PUBLIC_URL: ' https://npm.example.com/// ' },
          })
        ).commands.registryConfig,
      ).toBe('npm config set @tools:registry https://npm.example.com');
      expect(
        (
          await runTest(getOrganizationDetailHandler({ slug: 'tools' }), {
            db: fixture.db,
            user: operator,
            env: { NPM_REGISTRY_PUBLIC_URL: '///' },
          })
        ).commands.registryConfig,
      ).toBe('npm config set @tools:registry http://127.0.0.1:8787');
    });

    it('records the actor and the previous state in organization audit events', async () => {
      const created = await createOrganization({
        data: { slug: 'ops', displayName: 'Ops', description: '' },
      });
      await updateOrganization({
        data: { organizationId: created.id, displayName: 'Operations', description: 'Ops' },
      });
      await archiveOrganization({ data: { organizationId: created.id } });

      const events = await runSql(
        Sql.readRows(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"`,
        ),
      );
      const byType = Object.fromEntries(events.map((event) => [event.eventType, event]));
      expect(
        events.every(
          (event) => event.actorUserId === 'operator-a' && event.actorLabel === operator.email,
        ),
      ).toBe(true);
      expect(parseJsonObject(byType['npm.organization.create']?.payloadJson ?? '{}')).toEqual({
        slug: 'ops',
        scope: '@ops',
        displayName: 'Ops',
        description: null,
        backfilledPackageCount: 0,
      });
      expect(parseJsonObject(byType['npm.organization.update']?.payloadJson ?? '{}')).toEqual({
        previous: {
          slug: 'ops',
          scope: '@ops',
          displayName: 'Ops',
          description: null,
          status: 'active',
        },
        next: { displayName: 'Operations', description: 'Ops' },
      });
      expect(parseJsonObject(byType['npm.organization.archive']?.payloadJson ?? '{}')).toEqual({
        previous: {
          slug: 'ops',
          scope: '@ops',
          displayName: 'Operations',
          description: 'Ops',
          status: 'active',
        },
        next: { status: 'archived' },
      });
      expect(byType['npm.organization.archive']).toMatchObject({
        targetType: 'organization',
        targetId: created.id,
      });
    });
  });

  describe('input schemas', () => {
    it('trims and lowercases slugs and keeps blank optional text as null', () => {
      expect(
        decodeSchema(CreateOrganizationSchema, {
          slug: ' Acme.Tools ',
          displayName: '  ',
          description: ' x ',
        }),
      ).toEqual({
        slug: 'acme.tools',
        displayName: null,
        description: 'x',
      });
      expect(decodeSchema(OrganizationDetailSchema, { slug: ' ABC ', extra: true })).toEqual({
        slug: 'abc',
      });
    });

    it('rejects empty, over-long and malformed slugs', () => {
      for (const slug of ['', '   ', 'x'.repeat(81)]) {
        expect(() => decodeSchema(OrganizationDetailSchema, { slug })).toThrow('Expected');
      }

      for (const slug of ['.dot', '@scope', 'a b', '_under', 'sl/ash']) {
        expect(() => decodeSchema(OrganizationDetailSchema, { slug })).toThrow(
          'invalid npm organization slug',
        );
      }

      expect(decodeSchema(OrganizationDetailSchema, { slug: '-ok' })).toEqual({ slug: '-ok' });
      expect(decodeSchema(OrganizationDetailSchema, { slug: 'x'.repeat(80) }).slug).toHaveLength(
        80,
      );
    });

    it('requires a non-blank display name when updating and trims the id', () => {
      expect(() =>
        decodeSchema(UpdateOrganizationSchema, {
          organizationId: 'o',
          displayName: '  ',
          description: '',
        }),
      ).toThrow('Expected');
      expect(
        decodeSchema(UpdateOrganizationSchema, {
          organizationId: ' o ',
          displayName: ' Name ',
          description: '',
        }),
      ).toEqual({
        organizationId: 'o',
        displayName: 'Name',
        description: null,
      });
      expect(() =>
        decodeSchema(UpdateOrganizationSchema, {
          organizationId: 'o',
          displayName: 'n'.repeat(121),
          description: '',
        }),
      ).toThrow('Display name must be at most 120 characters.');
    });

    it('rejects non-string and missing fields', () => {
      expect(() =>
        decodeSchema(CreateOrganizationSchema, { slug: 'ok', displayName: null, description: '' }),
      ).toThrow('Expected');
      expect(() => decodeSchema(CreateOrganizationSchema, { slug: 'ok', description: '' })).toThrow(
        'Missing key',
      );
      expect(() => decodeSchema(CreateOrganizationSchema, undefined)).toThrow('Expected');
    });
  });
});

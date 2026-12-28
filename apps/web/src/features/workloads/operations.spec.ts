import type { Env } from '@/server/env.server.ts';
import type { WebServices } from '@/server/runtime/layer.server.ts';
import type { CookieJar, RecordedHeaders } from '@/server/runtime/request.server.ts';
import type { HandlerError } from '@/server/runtime/thrown.server.ts';
import type { TestServicesRuntime } from '@/test/runtime.ts';
import type { RegistryManagementFixture, RegistryManagementTestDb } from '@/test/test-utils.ts';
import type { Insert } from '@tarlane/db';

import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { toThrown } from '@/server/runtime/thrown.server.ts';
import { WORKLOAD_NOT_FOUND_MESSAGE, WORKLOAD_STALE_MESSAGE } from '@/server/workloads.shared.ts';
import { makeTestServicesRuntime, runTest } from '@/test/runtime.ts';
import {
  createRegistryManagementFixture,
  seedRegistryPackage,
  seedRegistryUser,
} from '@/test/test-utils.ts';
import * as schema from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { MAX_WORKLOADS } from '@tarlane/trusted-publishing';
import { Effect, Exit, Schema } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import {
  createWorkloadHandler,
  deleteWorkloadHandler,
  getWorkloadHandler,
  getWorkloadSessionsHandler,
  listWorkloadsHandler,
  revokeWorkloadSessionsHandler,
  setWorkloadEnabledHandler,
  updateWorkloadHandler,
} from './operations.server.ts';

const parseJsonObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const parseCountRow = Schema.decodeUnknownSync(Schema.Struct({ n: Schema.Number }));

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

type ServerFunctionMocks = {
  user: {
    id: string;
    email: string;
    displayName: string | null;
    role: 'admin' | 'member';
  };
  env: Partial<Env>;
};

const serverFunctionMocks: ServerFunctionMocks = {
  user: {
    id: 'operator-a',
    email: 'operator@example.com',
    displayName: null,
    role: 'admin',
  },
  env: {
    OIDC_AUDIENCE: 'npm:registry.example.com',
    NPM_REGISTRY_PUBLIC_URL: 'https://registry.example.com/',
    TRUSTED_PUBLISHING_GITHUB_TOKEN: 'gh-token',
  },
};

/**
 * Switches the signed-in user for the next operation calls.
 */
function actAs(id: string, role: 'admin' | 'member') {
  serverFunctionMocks.user.id = id;
  serverFunctionMocks.user.email =
    id === 'operator-a' ? 'operator@example.com' : `${id}@example.com`;
  serverFunctionMocks.user.role = role;
}

const vercelClaims = {
  owner_id: 'team_abc123',
  project_id: 'prj_def456',
  environments: ['preview', 'production'],
};

const githubClaims = { repository: 'acme/widget', workflow_ref: { file: 'release.yml' } };

const circleciClaims = {
  'oidc.circleci.com/org-id': 'AAAAAAAA-1111-2222-3333-444444444444',
  'oidc.circleci.com/project-id': 'bbbbbbbb-1111-2222-3333-444444444444',
  'oidc.circleci.com/pipeline-definition-id': 'cccccccc-1111-2222-3333-444444444444',
  'oidc.circleci.com/vcs-origin': 'github.com/acme/widget',
};

/**
 * Inserts a workload row directly.
 */
async function seedWorkload(
  db: RegistryManagementTestDb,
  input: Partial<Insert<typeof schema.workloads>> & { id: string },
): Promise<void> {
  await runSql(
    db`INSERT INTO "workloads" ${db.insert({
      name: input.id,
      provider: 'vercel',
      claimsJson: JSON.stringify({
        ...vercelClaims,
        project_id: `prj_${input.id.replaceAll(/[^A-Za-z0-9]/g, '')}`,
      }),
      subjectOwnerId: 'team_abc123',
      subjectId: `prj_${input.id.replaceAll(/[^A-Za-z0-9]/g, '')}`,
      audience: 'npm:registry.example.com',
      createdAt: 100,
      updatedAt: 100,
      ...input,
    })}`,
  );
}

/**
 * Inserts an OIDC session token linked to a workload.
 */
async function seedSession(
  db: RegistryManagementTestDb,
  input: {
    tokenId: string;
    workloadId: string;
    expiresAt?: number;
    revokedAt?: number | null;
    createdAt?: number;
  },
): Promise<void> {
  const expiresAt = input.expiresAt ?? Math.floor(Date.now() / 1000) + 900;
  await runSql(
    db`INSERT INTO "npm_tokens" ${db.insert({
      id: input.tokenId,
      name: `OIDC install session ${input.tokenId}`,
      tokenPrefix: `prefix-${input.tokenId}`,
      tokenHash: `hash-${input.tokenId}`,
      tokenMask: `mask-${input.tokenId}`,
      ownerUserId: null,
      kind: 'oidc_session',
      readonly: 1,
      canRead: 1,
      canPublish: 0,
      expiresAt,
      revokedAt: input.revokedAt ?? null,
    })}`,
  );
  await runSql(
    db`INSERT INTO "npm_oidc_sessions" ${db.insert({
      tokenId: input.tokenId,
      kind: 'install',
      provider: 'vercel',
      providerSubjectHash: 'subject-hash',
      repository: 'acme/widget',
      environment: 'production',
      clientMetadataJson: JSON.stringify({ deploymentId: 'dpl_1', ignored: 1 }),
      expiresAt,
      createdAt: input.createdAt ?? 200,
    })}`,
  );
  await runSql(
    db`INSERT INTO "npm_oidc_session_workloads" ${db.insert({ tokenId: input.tokenId, workloadId: input.workloadId })}`,
  );
}

/**
 * Reads the revocation timestamp of a token.
 */
async function revokedAt(db: RegistryManagementTestDb, tokenId: string): Promise<number | null> {
  const row = await runSql(
    Sql.first(
      { revokedAt: schema.tokens.fields.revokedAt },
      db`SELECT "npm_tokens"."revoked_at" AS "revokedAt"
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${tokenId}`,
    ),
  );
  return row?.revokedAt ?? null;
}

/**
 * Reads audit events in insertion order.
 */
async function auditEvents(db: RegistryManagementTestDb) {
  const rows = await runSql(
    Sql.readRows(
      schema.auditLogs,
      db`SELECT *
FROM "audit_logs"`,
    ),
  );
  return rows.map((row) => ({
    id: row.id,
    eventType: row.eventType,
    actorType: row.actorType,
    actorUserId: row.actorUserId,
    actorLabel: row.actorLabel,
    targetType: row.targetType,
    targetId: row.targetId,
    artifactKind: row.artifactKind,
    payload: parseJsonObject(row.payloadJson),
  }));
}

describe('workload functions', () => {
  let fixture: RegistryManagementFixture;
  let runtime: TestServicesRuntime;
  const fetchMock = vi.fn<FetchFn>();
  /**
   * Runs a handler as the signed-in user on services shared by every call of the test, so generated
   * ids keep counting up across calls.
   */
  const run = async <A>(
    effect: Effect.Effect<A, HandlerError, WebServices | CookieJar | RecordedHeaders>,
  ): Promise<A> => {
    const exit = await runtime.runPromiseExit(
      effect.pipe(Effect.provide(CurrentUser.layerTest({ ...serverFunctionMocks.user }))),
    );
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }

    throw toThrown(exit.cause);
  };
  const listWorkloads = () => run(listWorkloadsHandler());
  const getWorkload = (input: { data: unknown }) => run(getWorkloadHandler(input.data));
  const getWorkloadSessions = (input: { data: unknown }) =>
    run(getWorkloadSessionsHandler(input.data));
  const createWorkload = (input: { data: unknown }) => run(createWorkloadHandler(input.data));
  const updateWorkload = (input: { data: unknown }) => run(updateWorkloadHandler(input.data));
  const setWorkloadEnabled = (input: { data: unknown }) =>
    run(setWorkloadEnabledHandler(input.data));
  const revokeWorkloadSessions = (input: { data: unknown }) =>
    run(revokeWorkloadSessionsHandler(input.data));
  const deleteWorkload = (input: { data: unknown }) => run(deleteWorkloadHandler(input.data));
  const workloadRow = () =>
    runSql(
      Sql.readFirst(
        schema.workloads,
        fixture.db`SELECT *
FROM "workloads"
WHERE "workloads"."id" = ${'wl_web'}`,
      ),
    );
  const currentRevision = async () =>
    (await getWorkload({ data: { workloadId: 'wl_web' } }))?.revision;
  const workloadVersion = async (id: string) =>
    (
      await runSql(
        Sql.readFirst(
          schema.workloads,
          fixture.db`SELECT *
FROM "workloads"
WHERE "workloads"."id" = ${id}`,
        ),
      )
    )?.authVersion;

  /**
   * Runs the update handler with `beforeWrite` executed after the handler read the workload and
   * right before its write batch, as a concurrent request would.
   */
  async function updateWithConcurrentChange(data: unknown, beforeWrite: () => Promise<void>) {
    const originalBatch = fixture.db.config.db.batch.bind(fixture.db.config.db);
    let pending: (() => Promise<void>) | null = beforeWrite;
    const spy = vi.spyOn(fixture.db.config.db, 'batch').mockImplementation((statements) => {
      const hook = pending;
      pending = null;
      if (hook === null) {
        return originalBatch(statements);
      }

      return hook().then(() => originalBatch(statements));
    });
    try {
      return await updateWorkload({ data });
    } finally {
      spy.mockRestore();
    }
  }

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    runtime = makeTestServicesRuntime({ db: fixture.db, env: serverFunctionMocks.env });
    await seedRegistryUser(fixture.db, serverFunctionMocks.user);
    await seedRegistryUser(fixture.db, {
      id: 'member-a',
      email: 'member-a@example.com',
      role: 'member',
    });
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string) =>
      url.startsWith('https://api.github.com/')
        ? Response.json({ id: 9001, owner: { id: 42 } })
        : Response.json({ id: 77, namespace: { id: 7 } }),
    );
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(async () => {
    await runtime.dispose();
    fixture.close();
    actAs('operator-a', 'admin');
    vi.unstubAllGlobals();
  });

  describe('createWorkload', () => {
    it('creates a Vercel workload with labels, audience snapshot, and an audit event', async () => {
      const { id } = await createWorkload({
        data: {
          provider: 'vercel',
          name: '  Web production  ',
          description: 'Installs for the storefront',
          readTokenTtlSeconds: 900,
          claims: { ...vercelClaims, environments: ['production', 'development', 'preview'] },
          subjectOwnerLabel: 'acme',
          subjectLabel: 'storefront',
        },
      });
      expect(id).toMatch(/^wl_[A-Za-z0-9]{21}$/);
      const row = await runSql(
        Sql.readFirst(
          schema.workloads,
          fixture.db`SELECT *
FROM "workloads"
WHERE "workloads"."id" = ${id}`,
        ),
      );
      expect(row).toMatchObject({
        name: 'Web production',
        description: 'Installs for the storefront',
        provider: 'vercel',
        subjectOwnerId: 'team_abc123',
        subjectId: 'prj_def456',
        subjectOwnerLabel: 'acme',
        subjectLabel: 'storefront',
        audience: 'npm:registry.example.com',
        readTokenTtlSeconds: 900,
        enabled: 1,
        origin: 'dashboard',
        createdByUserId: 'operator-a',
      });
      // Development stays opted in and environments are stored in canonical order.
      expect(parseJsonObject(row?.claimsJson ?? '{}')).toEqual({
        owner_id: 'team_abc123',
        project_id: 'prj_def456',
        environments: ['development', 'preview', 'production'],
      });
      const events = await auditEvents(fixture.db);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        eventType: 'workload.create',
        actorUserId: 'operator-a',
        actorLabel: 'operator@example.com',
        targetType: 'workload',
        targetId: id,
      });
      expect(events[0]?.payload).toMatchObject({
        provider: 'vercel',
        origin: 'dashboard',
        readTokenTtlSeconds: 900,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('resolves GitHub repositories to immutable ids with the configured token', async () => {
      const { id } = await createWorkload({
        data: { provider: 'github', name: 'Release', claims: githubClaims },
      });
      const row = await runSql(
        Sql.readFirst(
          schema.workloads,
          fixture.db`SELECT *
FROM "workloads"
WHERE "workloads"."id" = ${id}`,
        ),
      );
      expect(row).toMatchObject({
        subjectOwnerId: '42',
        subjectId: '9001',
        subjectOwnerLabel: 'acme',
        subjectLabel: 'widget',
        readTokenTtlSeconds: 1800,
        claimsJson: JSON.stringify(githubClaims),
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] ?? [];
      expect(url).toBe('https://api.github.com/repos/acme/widget');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer gh-token');
    });

    it('reports private or missing GitHub repositories with the resolver message', async () => {
      fetchMock.mockImplementation(async () => new Response('', { status: 404 }));

      await expect(
        createWorkload({ data: { provider: 'github', name: 'Release', claims: githubClaims } }),
      ).rejects.toThrow('TRUSTED_PUBLISHING_GITHUB_TOKEN must be configured');
      expect(
        await runSql(
          Sql.readRows(
            schema.workloads,
            fixture.db`SELECT *
FROM "workloads"`,
          ),
        ),
      ).toHaveLength(0);
    });

    it('takes CircleCI ids from the claims without calling any API', async () => {
      const { id } = await createWorkload({
        data: { provider: 'circleci', name: 'CI', claims: circleciClaims },
      });
      const row = await runSql(
        Sql.readFirst(
          schema.workloads,
          fixture.db`SELECT *
FROM "workloads"
WHERE "workloads"."id" = ${id}`,
        ),
      );
      expect(row).toMatchObject({
        subjectOwnerId: 'aaaaaaaa-1111-2222-3333-444444444444',
        subjectId: 'bbbbbbbb-1111-2222-3333-444444444444',
        subjectOwnerLabel: 'acme',
        subjectLabel: 'widget',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('resolves GitLab projects to immutable ids', async () => {
      const { id } = await createWorkload({
        data: { provider: 'gitlab', name: 'GitLab', claims: { project_path: 'group/sub/widget' } },
      });
      const row = await runSql(
        Sql.readFirst(
          schema.workloads,
          fixture.db`SELECT *
FROM "workloads"
WHERE "workloads"."id" = ${id}`,
        ),
      );
      expect(row).toMatchObject({ subjectOwnerId: '7', subjectId: '77' });
      expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
        'https://gitlab.com/api/v4/projects/group%2Fsub%2Fwidget',
      );
    });

    it('sends the GitLab token to gitlab.com only, and each provider token only to its own host', async () => {
      const gitlab = await runTest(
        createWorkloadHandler({
          provider: 'gitlab',
          name: 'GitLab',
          claims: { project_path: 'group/sub/widget' },
        }),
        {
          db: fixture.db,
          user: serverFunctionMocks.user,
          env: { ...serverFunctionMocks.env, TRUSTED_PUBLISHING_GITLAB_TOKEN: 'gl-token' },
        },
      );
      expect(gitlab.id).toMatch(/^wl_/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] ?? [];
      expect(url).toBe('https://gitlab.com/api/v4/projects/group%2Fsub%2Fwidget');
      expect(new Headers(init?.headers).get('private-token')).toBe('gl-token');
      expect(new Headers(init?.headers).get('authorization')).toBeNull();
      expect(init?.redirect).toBe('manual');
    });

    it('shows the resolver message when the provider cannot be reached or answers with an error', async () => {
      fetchMock.mockImplementation(async () => {
        throw new TypeError('network down');
      });
      await expect(
        createWorkload({ data: { provider: 'github', name: 'Release', claims: githubClaims } }),
      ).rejects.toThrow('Unable to resolve trusted publisher repository identity');

      fetchMock.mockImplementation(async () => new Response('', { status: 500 }));
      await expect(
        createWorkload({ data: { provider: 'github', name: 'Release', claims: githubClaims } }),
      ).rejects.toThrow('Unable to resolve trusted publisher repository identity');
      expect(
        await runSql(
          Sql.readRows(
            schema.workloads,
            fixture.db`SELECT *
FROM "workloads"`,
          ),
        ),
      ).toHaveLength(0);
    });

    it.each([
      [{ ...vercelClaims, owner_id: 'acme corp' }, 'Vercel Team ID (usually team_…)'],
      [{ ...vercelClaims, project_id: 'def456' }, 'Vercel Project ID (prj_…)'],
      [{ ...vercelClaims, environments: ['staging'] }, 'production, preview, or development'],
      [{ ...vercelClaims, custom_environment_ids: ['staging'] }, 'env_…'],
      [{ ...vercelClaims, environments: [] }, 'at least one Vercel environment'],
      [{ ...vercelClaims, extra: true }, 'Invalid Vercel configuration: extra: Unrecognized key'],
    ])('rejects invalid Vercel claims %#', async (claims, message) => {
      await expect(
        createWorkload({ data: { provider: 'vercel', name: 'Web', claims } }),
      ).rejects.toThrow(message);
    });

    it('rejects invalid GitHub claims and out-of-range fields', async () => {
      await expect(
        createWorkload({
          data: {
            provider: 'github',
            name: 'x',
            claims: { repository: 'acme/widget', branch: 'main' },
          },
        }),
      ).rejects.toThrow('Invalid GitHub Actions configuration: branch: Unrecognized key');
      await expect(
        createWorkload({
          data: { provider: 'vercel', name: 'x', claims: vercelClaims, readTokenTtlSeconds: 299 },
        }),
      ).rejects.toThrow('between 5 and 60 minutes');
      await expect(
        createWorkload({
          data: { provider: 'vercel', name: 'x', claims: vercelClaims, readTokenTtlSeconds: 3601 },
        }),
      ).rejects.toThrow('between 5 and 60 minutes');
      await expect(
        createWorkload({
          data: { provider: 'vercel', name: 'x'.repeat(101), claims: vercelClaims },
        }),
      ).rejects.toThrow('Name must be at most 100 characters.');
      await expect(
        createWorkload({ data: { provider: 'vercel', name: '   ', claims: vercelClaims } }),
      ).rejects.toThrow('Name is required.');
      await expect(
        createWorkload({
          data: {
            provider: 'vercel',
            name: 'x',
            description: 'd'.repeat(501),
            claims: vercelClaims,
          },
        }),
      ).rejects.toThrow('Description must be at most 500 characters.');
      expect(
        await runSql(
          Sql.readRows(
            schema.workloads,
            fixture.db`SELECT *
FROM "workloads"`,
          ),
        ),
      ).toHaveLength(0);
    });

    it('refuses a second workload with the same identity, naming the existing one', async () => {
      await createWorkload({ data: { provider: 'vercel', name: 'First', claims: vercelClaims } });

      await expect(
        createWorkload({
          data: {
            provider: 'vercel',
            name: 'Second',
            claims: { ...vercelClaims, environments: ['preview', 'production'] },
          },
        }),
      ).rejects.toThrow('A workload with this identity already exists: First');
      // Different selectors are a different identity.
      await createWorkload({
        data: {
          provider: 'vercel',
          name: 'Preview',
          claims: { ...vercelClaims, environments: ['preview'] },
        },
      });
      expect(
        await runSql(
          Sql.readRows(
            schema.workloads,
            fixture.db`SELECT *
FROM "workloads"`,
          ),
        ),
      ).toHaveLength(2);
    });

    it('reports the existing workload’s id and state so the dashboard can link to it', async () => {
      const { id } = await createWorkload({
        data: { provider: 'vercel', name: 'First', claims: vercelClaims },
      });
      await setWorkloadEnabled({ data: { workloadId: id, enabled: false } });

      const error = await createWorkload({
        data: { provider: 'vercel', name: 'Second', claims: vercelClaims },
      }).catch((error_: unknown) => error_);
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({
        message: `A workload with this identity already exists: First [${id}|disabled]`,
      });
    });

    it('refuses to create workloads while OIDC_AUDIENCE is empty', async () => {
      await expect(
        runTest(createWorkloadHandler({ provider: 'vercel', name: 'Web', claims: vercelClaims }), {
          db: fixture.db,
          user: serverFunctionMocks.user,
          env: { ...serverFunctionMocks.env, OIDC_AUDIENCE: '' },
        }),
      ).rejects.toThrow('OIDC_AUDIENCE is not configured.');
      expect(
        await runSql(
          Sql.readRows(
            schema.workloads,
            fixture.db`SELECT *
FROM "workloads"`,
          ),
        ),
      ).toHaveLength(0);
    });

    it('turns schema issues into one readable message', async () => {
      await expect(
        createWorkload({ data: { provider: 'vercel', name: '   ', claims: vercelClaims } }),
      ).rejects.toThrow('Name is required.');
    });

    it('treats stored CircleCI claims with unsorted contexts as the same identity', async () => {
      const contexts = [
        'ffffffff-1111-2222-3333-444444444444',
        'eeeeeeee-1111-2222-3333-444444444444',
      ];
      await seedWorkload(fixture.db, {
        id: 'wl_migrated',
        name: 'Migrated',
        provider: 'circleci',
        origin: 'migration',
        claimsJson: JSON.stringify({
          ...circleciClaims,
          'oidc.circleci.com/org-id': 'aaaaaaaa-1111-2222-3333-444444444444',
          'oidc.circleci.com/context-ids': contexts,
        }),
        subjectOwnerId: 'aaaaaaaa-1111-2222-3333-444444444444',
        subjectId: 'bbbbbbbb-1111-2222-3333-444444444444',
      });

      await expect(
        createWorkload({
          data: {
            provider: 'circleci',
            name: 'CI',
            claims: { ...circleciClaims, 'oidc.circleci.com/context-ids': contexts },
          },
        }),
      ).rejects.toThrow('A workload with this identity already exists: Migrated');
    });

    it('allows the same identity under a different audience snapshot', async () => {
      await seedWorkload(fixture.db, {
        id: 'wl_old',
        claimsJson: JSON.stringify(vercelClaims),
        subjectId: 'prj_def456',
        audience: 'npm:old.example.com',
      });

      await expect(
        createWorkload({ data: { provider: 'vercel', name: 'New', claims: vercelClaims } }),
      ).resolves.toMatchObject({ id: expect.stringMatching(/^wl_/) });
    });

    it('requires an administrator', async () => {
      actAs('member-a', 'member');

      await expect(
        createWorkload({ data: { provider: 'vercel', name: 'Web', claims: vercelClaims } }),
      ).rejects.toThrow('This action requires an administrator.');
    });
  });

  describe('reads', () => {
    beforeEach(async () => {
      await runSql(
        fixture.db`INSERT INTO "npm_organizations" ${fixture.db.insert({
          id: 'org-acme',
          slug: 'acme',
          scope: '@acme',
          displayName: 'Acme',
          createdAt: 100,
          updatedAt: 100,
        })}`,
      );
      await seedRegistryPackage(fixture.db, { packageName: '@acme/widget', scope: '@acme' });
      await seedRegistryPackage(fixture.db, { packageName: 'solo', scope: null });
      await seedWorkload(fixture.db, {
        id: 'wl_github',
        name: 'Release',
        provider: 'github',
        claimsJson: JSON.stringify(githubClaims),
        subjectOwnerId: '42',
        subjectId: '9001',
        subjectOwnerLabel: 'acme',
        subjectLabel: 'widget',
        createdByUserId: 'operator-a',
        lastExchangedAt: 500,
      });
      await seedWorkload(fixture.db, {
        id: 'wl_github_any',
        name: 'Any workflow',
        provider: 'github',
        claimsJson: JSON.stringify({ repository: 'acme/widget' }),
        subjectOwnerId: '42',
        subjectId: '9001',
        audience: 'npm:old.example.com',
        enabled: 0,
      });
      await runSql(
        fixture.db.batch(
          [
            {
              id: 'wg_pkg',
              workloadId: 'wl_github',
              packageName: 'solo',
              permission: 'publish',
              allowPublish: 0,
              allowStage: 1,
              allowDistTag: 0,
              grantedByUserId: 'operator-a',
            },
            {
              id: 'wg_org',
              workloadId: 'wl_github',
              organizationId: 'org-acme',
              permission: 'read',
            },
          ].map(
            (record) => fixture.db`INSERT INTO "npm_workload_grants" ${fixture.db.insert(record)}`,
          ),
        ),
      );
    });

    it('determines manageable grants from ownership independently of target results', async () => {
      actAs('member-a', 'member');
      await runSql(
        fixture.db.batch(
          [
            { id: 'pgr_org', userId: 'member-a', organizationId: 'org-acme', role: 'owner' },
            { id: 'pgr_pkg', userId: 'member-a', packageName: 'solo', role: 'maintainer' },
          ].map(
            (record) => fixture.db`INSERT INTO "npm_publish_grants" ${fixture.db.insert(record)}`,
          ),
        ),
      );
      const detail = await getWorkload({ data: { workloadId: 'wl_github' } });
      expect(detail?.manageableGrantIds).toEqual(['wg_org']);
    });

    it('lists workloads with grant counts and audience freshness for members', async () => {
      actAs('member-a', 'member');

      const list = await listWorkloads();
      expect(list.map((workload) => workload.id)).toEqual(['wl_github_any', 'wl_github']);
      expect(list[1]).toMatchObject({
        name: 'Release',
        provider: 'github',
        claims: githubClaims,
        enabled: true,
        origin: 'dashboard',
        audienceIsCurrent: true,
        packageGrantCount: 1,
        organizationGrantCount: 1,
        publishGrantCount: 1,
        lastExchangedAt: 500,
        createdByEmail: 'operator@example.com',
        createdByTokenName: null,
      });
      expect(list[0]).toMatchObject({
        enabled: false,
        audienceIsCurrent: false,
        packageGrantCount: 0,
      });
    });

    it('returns workload detail with grants, registry URL, and related workloads', async () => {
      actAs('member-a', 'member');

      const detail = await getWorkload({ data: { workloadId: 'wl_github' } });
      expect(detail).toMatchObject({
        id: 'wl_github',
        registryUrl: 'https://registry.example.com',
        currentAudience: 'npm:registry.example.com',
        relatedWorkloads: [{ id: 'wl_github_any', name: 'Any workflow', enabled: false }],
      });
      expect(detail?.grants).toEqual([
        expect.objectContaining({
          id: 'wg_org',
          organizationScope: '@acme',
          organizationName: 'Acme',
          permission: 'read',
          actions: { allowPublish: false, allowStage: false, allowDistTag: false },
        }),
        expect.objectContaining({
          id: 'wg_pkg',
          packageName: 'solo',
          permission: 'publish',
          actions: { allowPublish: false, allowStage: true, allowDistTag: false },
          grantedByLabel: 'operator@example.com',
          workloadIdentityLabel: 'acme/widget',
        }),
      ]);
      expect(await getWorkload({ data: { workloadId: 'wl_missing' } })).toBeNull();
    });

    it('lists recent sessions with status and client metadata', async () => {
      const now = Math.floor(Date.now() / 1000);
      await seedSession(fixture.db, {
        tokenId: 'tok_active',
        workloadId: 'wl_github',
        createdAt: 300,
      });
      await seedSession(fixture.db, {
        tokenId: 'tok_expired',
        workloadId: 'wl_github',
        expiresAt: now - 10,
        createdAt: 200,
      });
      await seedSession(fixture.db, {
        tokenId: 'tok_revoked',
        workloadId: 'wl_github',
        revokedAt: 250,
        createdAt: 100,
      });
      await seedSession(fixture.db, { tokenId: 'tok_other', workloadId: 'wl_github_any' });
      actAs('member-a', 'member');

      const sessions = await getWorkloadSessions({ data: { workloadId: 'wl_github' } });
      expect(sessions.map((session) => [session.tokenId, session.status])).toEqual([
        ['tok_active', 'active'],
        ['tok_expired', 'expired'],
        ['tok_revoked', 'revoked'],
      ]);
      expect(sessions[0]).toMatchObject({
        kind: 'install',
        provider: 'vercel',
        environment: 'production',
        clientMetadata: { deploymentId: 'dpl_1' },
      });
    });
  });

  describe('mutations', () => {
    beforeEach(async () => {
      await seedRegistryPackage(fixture.db, { packageName: 'solo', scope: null });
      await seedWorkload(fixture.db, {
        id: 'wl_web',
        name: 'Web',
        claimsJson: JSON.stringify(vercelClaims),
        subjectId: 'prj_def456',
        subjectOwnerLabel: 'acme',
        subjectLabel: 'web',
      });
      await seedWorkload(fixture.db, { id: 'wl_other' });
      await runSql(
        fixture.db`INSERT INTO "npm_workload_grants" ${fixture.db.insert({ id: 'wg_web', workloadId: 'wl_web', packageName: 'solo', permission: 'read' })}`,
      );
      await seedSession(fixture.db, { tokenId: 'tok_web', workloadId: 'wl_web' });
      await seedSession(fixture.db, { tokenId: 'tok_other', workloadId: 'wl_other' });
    });

    it.each([
      ['updateWorkload', () => updateWorkload({ data: { workloadId: 'wl_web', name: 'Renamed' } })],
      [
        'setWorkloadEnabled',
        () => setWorkloadEnabled({ data: { workloadId: 'wl_web', enabled: false } }),
      ],
      ['revokeWorkloadSessions', () => revokeWorkloadSessions({ data: { workloadId: 'wl_web' } })],
      ['deleteWorkload', () => deleteWorkload({ data: { workloadId: 'wl_web' } })],
    ])('%s requires an administrator', async (_name, call) => {
      actAs('member-a', 'member');

      await expect(call()).rejects.toThrow('This action requires an administrator.');
      expect(await revokedAt(fixture.db, 'tok_web')).toBeNull();
      expect(await auditEvents(fixture.db)).toHaveLength(0);
    });

    it('does not restore restricted selectors when a concurrent rename only changes the name', async () => {
      const restricted = JSON.stringify({ ...vercelClaims, environments: ['production'] });

      await expect(
        updateWithConcurrentChange({ workloadId: 'wl_web', name: 'Storefront' }, async () => {
          await runSql(fixture.db`UPDATE "workloads" SET "claims_json" = ${restricted}
WHERE "workloads"."id" = ${'wl_web'}`);
        }),
      ).resolves.toEqual({ ok: true, updated: true });

      expect(await workloadRow()).toMatchObject({ name: 'Storefront', claimsJson: restricted });
    });

    it('refuses a stale edit of selectors without revoking, writing or auditing anything', async () => {
      const before = await workloadRow();
      await runSql(fixture.db`UPDATE "workloads" SET "description" = ${'untouched'}
WHERE "workloads"."id" = ${'wl_web'}`);

      await expect(
        updateWithConcurrentChange(
          { workloadId: 'wl_web', claims: { ...vercelClaims, environments: ['production'] } },
          async () => {
            await runSql(fixture.db`UPDATE "workloads" SET "enabled" = ${0}
WHERE "workloads"."id" = ${'wl_web'}`);
          },
        ),
      ).rejects.toThrow(WORKLOAD_STALE_MESSAGE);

      const after = await workloadRow();
      expect(after?.claimsJson).toBe(before?.claimsJson);
      expect(after?.authVersion).toBe((before?.authVersion ?? 0) + 1);
      expect(await revokedAt(fixture.db, 'tok_web')).toBeNull();
      expect(await auditEvents(fixture.db)).toHaveLength(0);
    });

    it('refuses a rename that races another rename of the same field', async () => {
      await expect(
        updateWithConcurrentChange({ workloadId: 'wl_web', name: 'Mine' }, async () => {
          await runSql(fixture.db`UPDATE "workloads" SET "name" = ${'Theirs'}
WHERE "workloads"."id" = ${'wl_web'}`);
        }),
      ).rejects.toThrow(WORKLOAD_STALE_MESSAGE);

      expect((await workloadRow())?.name).toBe('Theirs');
    });

    it('lets a lifetime edit through when a concurrent change only renamed the workload', async () => {
      await expect(
        updateWithConcurrentChange({ workloadId: 'wl_web', readTokenTtlSeconds: 600 }, async () => {
          await runSql(fixture.db`UPDATE "workloads" SET "name" = ${'Theirs'}
WHERE "workloads"."id" = ${'wl_web'}`);
        }),
      ).resolves.toEqual({ ok: true, updated: true });

      expect(await workloadRow()).toMatchObject({ name: 'Theirs', readTokenTtlSeconds: 600 });
    });

    it('records no audit event when the workload is deleted while an edit is in flight', async () => {
      await expect(
        updateWithConcurrentChange(
          { workloadId: 'wl_web', name: 'Storefront', readTokenTtlSeconds: 600 },
          async () => {
            await runSql(fixture.db`DELETE FROM "workloads"
WHERE "workloads"."id" = ${'wl_web'}`);
          },
        ),
      ).rejects.toThrow(WORKLOAD_NOT_FOUND_MESSAGE);

      expect(await workloadRow()).toBeUndefined();
      expect(await auditEvents(fixture.db)).toEqual([]);
    });

    it('refuses an edit based on an older revision without revoking, writing or auditing anything', async () => {
      const rendered = await currentRevision();
      const restricted = JSON.stringify({ ...vercelClaims, environments: ['production'] });
      await runSql(fixture.db`UPDATE "workloads" SET "claims_json" = ${restricted}
WHERE "workloads"."id" = ${'wl_web'}`);
      const edit = { workloadId: 'wl_web', description: 'Storefront', claims: vercelClaims };
      await expect(updateWorkload({ data: { ...edit, revision: rendered } })).rejects.toThrow(
        WORKLOAD_STALE_MESSAGE,
      );
      await expect(updateWorkload({ data: { ...edit, revision: '' } })).rejects.toThrow(
        WORKLOAD_STALE_MESSAGE,
      );
      expect(await workloadRow()).toMatchObject({ claimsJson: restricted, description: null });
      expect(await revokedAt(fixture.db, 'tok_web')).toBeNull();
      expect(await auditEvents(fixture.db)).toEqual([]);

      await expect(
        updateWorkload({ data: { ...edit, revision: await currentRevision() } }),
      ).resolves.toEqual({ ok: true, updated: true });
    });

    it('keeps the revision when only state outside the edit form changes', async () => {
      const before = await getWorkload({ data: { workloadId: 'wl_web' } });
      await setWorkloadEnabled({ data: { workloadId: 'wl_web', enabled: false } });
      await runSql(fixture.db`DELETE FROM "npm_workload_grants"
WHERE "npm_workload_grants"."workload_id" = ${'wl_web'}`);

      await expect(
        updateWorkload({
          data: { workloadId: 'wl_web', name: 'Storefront', revision: before?.revision },
        }),
      ).resolves.toEqual({ ok: true, updated: true });
      expect(await workloadRow()).toMatchObject({ name: 'Storefront', enabled: 0 });
    });

    it('renames without revoking tokens and records the change', async () => {
      await expect(
        updateWorkload({ data: { workloadId: 'wl_web', name: 'Storefront', description: '' } }),
      ).resolves.toEqual({ ok: true, updated: true });

      expect(await revokedAt(fixture.db, 'tok_web')).toBeNull();
      const [event] = await auditEvents(fixture.db);
      expect(event).toMatchObject({
        eventType: 'workload.update',
        targetType: 'workload',
        targetId: 'wl_web',
      });
      expect(event?.payload).toMatchObject({
        name: 'Storefront',
        changes: { name: { before: 'Web', after: 'Storefront' } },
        sessionsRevoked: false,
      });
      await expect(
        updateWorkload({ data: { workloadId: 'wl_web', name: 'Storefront' } }),
      ).resolves.toEqual({
        ok: true,
        updated: false,
      });
      expect(await auditEvents(fixture.db)).toHaveLength(1);
    });

    it('keeps the description when it is omitted or undefined and clears it for null or blank text', async () => {
      await runSql(fixture.db`UPDATE "workloads" SET "description" = ${'Storefront installs'}
WHERE "workloads"."id" = ${'wl_web'}`);
      const description = async () =>
        (
          await runSql(
            Sql.readFirst(
              schema.workloads,
              fixture.db`SELECT *
FROM "workloads"
WHERE "workloads"."id" = ${'wl_web'}`,
            ),
          )
        )?.description;

      await expect(
        updateWorkload({ data: { workloadId: 'wl_web', name: 'One' } }),
      ).resolves.toMatchObject({
        updated: true,
      });
      expect(await description()).toBe('Storefront installs');
      await updateWorkload({ data: { workloadId: 'wl_web', name: 'Two', description: undefined } });
      expect(await description()).toBe('Storefront installs');
      await updateWorkload({ data: { workloadId: 'wl_web', description: '  Trimmed  ' } });
      expect(await description()).toBe('Trimmed');
      await updateWorkload({ data: { workloadId: 'wl_web', description: null } });
      expect(await description()).toBeNull();
      await updateWorkload({ data: { workloadId: 'wl_web', description: 'again' } });
      await updateWorkload({ data: { workloadId: 'wl_web', description: '   ' } });
      expect(await description()).toBeNull();
    });

    it('revokes only this workload’s live tokens when selectors or the token lifetime change', async () => {
      await updateWorkload({
        data: {
          workloadId: 'wl_web',
          claims: { ...vercelClaims, environments: ['production'] },
          labels: { subjectLabel: 'storefront' },
        },
      });

      expect(await revokedAt(fixture.db, 'tok_web')).not.toBeNull();
      expect(await revokedAt(fixture.db, 'tok_other')).toBeNull();
      const row = await runSql(
        Sql.readFirst(
          schema.workloads,
          fixture.db`SELECT *
FROM "workloads"
WHERE "workloads"."id" = ${'wl_web'}`,
        ),
      );
      expect(parseJsonObject(row?.claimsJson ?? '{}')).toMatchObject({
        environments: ['production'],
      });
      expect(row?.subjectLabel).toBe('storefront');
      const [event] = await auditEvents(fixture.db);
      expect(event?.payload).toMatchObject({
        sessionsRevoked: true,
        changes: {
          claimsJson: {
            before: { environments: ['preview', 'production'] },
            after: { environments: ['production'] },
          },
          subjectLabel: { before: 'web', after: 'storefront' },
        },
      });

      await seedSession(fixture.db, { tokenId: 'tok_web_2', workloadId: 'wl_web' });
      await updateWorkload({ data: { workloadId: 'wl_web', readTokenTtlSeconds: 600 } });
      expect(await revokedAt(fixture.db, 'tok_web_2')).not.toBeNull();
    });

    it('does not revoke tokens when new claims canonicalize to the stored ones', async () => {
      const contexts = [
        'ffffffff-1111-2222-3333-444444444444',
        'eeeeeeee-1111-2222-3333-444444444444',
      ];
      await seedWorkload(fixture.db, {
        id: 'wl_ci',
        provider: 'circleci',
        claimsJson: JSON.stringify({
          ...circleciClaims,
          'oidc.circleci.com/org-id': 'aaaaaaaa-1111-2222-3333-444444444444',
          'oidc.circleci.com/context-ids': contexts,
        }),
        subjectOwnerId: 'aaaaaaaa-1111-2222-3333-444444444444',
        subjectId: 'bbbbbbbb-1111-2222-3333-444444444444',
      });
      await seedSession(fixture.db, { tokenId: 'tok_ci', workloadId: 'wl_ci' });

      await updateWorkload({
        data: {
          workloadId: 'wl_ci',
          name: 'Renamed',
          claims: {
            ...circleciClaims,
            'oidc.circleci.com/org-id': 'aaaaaaaa-1111-2222-3333-444444444444',
            'oidc.circleci.com/context-ids': contexts.toReversed(),
          },
        },
      });

      expect(await revokedAt(fixture.db, 'tok_ci')).toBeNull();
    });

    it('refuses an edit that would duplicate another workload’s identity', async () => {
      const other = await runSql(
        Sql.first(
          { claimsJson: schema.workloads.fields.claimsJson },
          fixture.db`SELECT "workloads"."claims_json" AS "claimsJson"
FROM "workloads"
WHERE "workloads"."id" = ${'wl_other'}`,
        ),
      );
      await expect(
        updateWorkload({
          data: { workloadId: 'wl_web', claims: parseJsonObject(other?.claimsJson ?? '{}') },
        }),
      ).rejects.toThrow('A workload with this identity already exists: wl_other');
    });

    it('re-resolves GitHub ids only when the repository changes', async () => {
      await seedWorkload(fixture.db, {
        id: 'wl_gh',
        provider: 'github',
        claimsJson: JSON.stringify(githubClaims),
        subjectOwnerId: '42',
        subjectId: '9001',
        subjectOwnerLabel: 'acme',
        subjectLabel: 'widget',
      });

      await updateWorkload({
        data: { workloadId: 'wl_gh', claims: { repository: 'acme/widget' } },
      });
      expect(fetchMock).not.toHaveBeenCalled();

      fetchMock.mockImplementation(async () => Response.json({ id: 1234, owner: { id: 42 } }));
      await updateWorkload({
        data: { workloadId: 'wl_gh', claims: { repository: 'acme/gadget' } },
      });
      const row = await runSql(
        Sql.readFirst(
          schema.workloads,
          fixture.db`SELECT *
FROM "workloads"
WHERE "workloads"."id" = ${'wl_gh'}`,
        ),
      );
      expect(row).toMatchObject({ subjectId: '1234', subjectLabel: 'gadget', provider: 'github' });
    });

    it('disables with token revocation and enables again', async () => {
      await setWorkloadEnabled({ data: { workloadId: 'wl_web', enabled: false } });

      expect(await revokedAt(fixture.db, 'tok_web')).not.toBeNull();
      expect(await revokedAt(fixture.db, 'tok_other')).toBeNull();
      await expect(
        setWorkloadEnabled({ data: { workloadId: 'wl_web', enabled: false } }),
      ).resolves.toEqual({
        ok: true,
        updated: false,
      });
      await setWorkloadEnabled({ data: { workloadId: 'wl_web', enabled: true } });
      const row = await runSql(
        Sql.readFirst(
          schema.workloads,
          fixture.db`SELECT *
FROM "workloads"
WHERE "workloads"."id" = ${'wl_web'}`,
        ),
      );
      expect(row?.enabled).toBe(1);
      expect((await auditEvents(fixture.db)).map((event) => event.eventType)).toEqual([
        'workload.disable',
        'workload.enable',
      ]);
    });

    it('revokes live sessions on request and reports the count', async () => {
      await seedSession(fixture.db, {
        tokenId: 'tok_web_expired',
        workloadId: 'wl_web',
        expiresAt: 1000,
      });

      await expect(revokeWorkloadSessions({ data: { workloadId: 'wl_web' } })).resolves.toEqual({
        revoked: 1,
      });
      await expect(revokeWorkloadSessions({ data: { workloadId: 'wl_web' } })).resolves.toEqual({
        revoked: 0,
      });
      expect(await revokedAt(fixture.db, 'tok_web_expired')).toBeNull();
      const events = await auditEvents(fixture.db);
      expect(events.map((event) => [event.eventType, event.payload.revoked])).toEqual([
        ['workload.sessions.revoke', 1],
        ['workload.sessions.revoke', 0],
      ]);
      await expect(revokeWorkloadSessions({ data: { workloadId: 'wl_missing' } })).rejects.toThrow(
        'Workload was not found.',
      );
    });

    it('bumps the authorization version on a manual revoke so in-flight exchanges cannot mint', async () => {
      const before = await workloadVersion('wl_web');

      await revokeWorkloadSessions({ data: { workloadId: 'wl_web' } });
      expect(await workloadVersion('wl_web')).toBe((before ?? 0) + 1);
      await revokeWorkloadSessions({ data: { workloadId: 'wl_web' } });
      expect(await workloadVersion('wl_web')).toBe((before ?? 0) + 2);
      expect(await workloadVersion('wl_other')).toBe(0);
    });

    it('deletes a workload with per-grant audit events after revoking its tokens', async () => {
      await expect(deleteWorkload({ data: { workloadId: 'wl_web' } })).resolves.toEqual({
        ok: true,
        deleted: true,
      });

      expect(await revokedAt(fixture.db, 'tok_web')).not.toBeNull();
      expect(await revokedAt(fixture.db, 'tok_other')).toBeNull();
      expect(
        await runSql(
          Sql.readRows(
            schema.workloads,
            fixture.db`SELECT *
FROM "workloads"
WHERE "workloads"."id" = ${'wl_web'}`,
          ),
        ),
      ).toEqual([]);
      expect(
        await runSql(
          Sql.readRows(
            schema.npmWorkloadGrants,
            fixture.db`SELECT *
FROM "npm_workload_grants"`,
          ),
        ),
      ).toEqual([]);
      const events = await auditEvents(fixture.db);
      expect(events.map((event) => event.eventType)).toEqual([
        'npm.workload_grant.delete',
        'workload.delete',
      ]);
      expect(events[0]).toMatchObject({
        targetType: 'artifact',
        targetId: 'solo',
        artifactKind: 'npm_package',
      });
      expect(events[0]?.payload).toMatchObject({
        grantId: 'wg_web',
        workloadId: 'wl_web',
        reason: 'workload_deleted',
        permission: 'read',
      });
      expect(events[1]?.payload).toMatchObject({ grantCount: 1, origin: 'dashboard' });
      await expect(deleteWorkload({ data: { workloadId: 'wl_web' } })).resolves.toEqual({
        ok: true,
        deleted: false,
      });
    });
  });
});

type BatchHooks = {
  beforeBatch: (() => void) | null;
};

describe('workload batches through the D1 driver', () => {
  let fixture: RegistryManagementFixture;
  const hooks: BatchHooks = { beforeBatch: null };
  let runtime: TestServicesRuntime;
  const run = async <A>(
    effect: Effect.Effect<A, HandlerError, WebServices | CookieJar | RecordedHeaders>,
  ): Promise<A> => {
    const exit = await runtime.runPromiseExit(
      effect.pipe(Effect.provide(CurrentUser.layerTest({ ...serverFunctionMocks.user }))),
    );
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }

    throw toThrown(exit.cause);
  };
  const workloadRow = () =>
    runSql(
      Sql.readFirst(
        schema.workloads,
        fixture.db`SELECT *
FROM "workloads"
WHERE "workloads"."id" = ${'wl_web'}`,
      ),
    );

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    hooks.beforeBatch = null;
    const originalBatch = fixture.db.config.db.batch.bind(fixture.db.config.db);
    vi.spyOn(fixture.db.config.db, 'batch').mockImplementation((statements) => {
      const hook = hooks.beforeBatch;
      hooks.beforeBatch = null;
      hook?.();
      return originalBatch(statements);
    });
    runtime = makeTestServicesRuntime({ db: fixture.db, env: serverFunctionMocks.env });
    await seedRegistryUser(fixture.db, serverFunctionMocks.user);
    await seedWorkload(fixture.db, {
      id: 'wl_web',
      name: 'Web',
      claimsJson: JSON.stringify(vercelClaims),
      subjectId: 'prj_def456',
      subjectOwnerLabel: 'acme',
      subjectLabel: 'web',
    });
    await seedSession(fixture.db, { tokenId: 'tok_web', workloadId: 'wl_web' });
  });

  afterEach(async () => {
    await runtime.dispose();
    fixture.close();
  });

  it('refuses a stale selector edit with the guard and writes the edit, its audit row and revocation otherwise', async () => {
    hooks.beforeBatch = () =>
      fixture.sqliteDb.exec("UPDATE workloads SET enabled = 0 WHERE id = 'wl_web'");
    await expect(
      run(
        updateWorkloadHandler({
          workloadId: 'wl_web',
          claims: { ...vercelClaims, environments: ['production'] },
        }),
      ),
    ).rejects.toThrow(WORKLOAD_STALE_MESSAGE);
    expect((await workloadRow())?.claimsJson).toBe(JSON.stringify(vercelClaims));
    expect(await auditEvents(fixture.db)).toEqual([]);

    fixture.sqliteDb.exec("UPDATE workloads SET enabled = 1 WHERE id = 'wl_web'");
    await expect(
      run(
        updateWorkloadHandler({
          workloadId: 'wl_web',
          name: 'Storefront',
          readTokenTtlSeconds: 600,
        }),
      ),
    ).resolves.toEqual({
      ok: true,
      updated: true,
    });
    expect(await workloadRow()).toMatchObject({ name: 'Storefront', readTokenTtlSeconds: 600 });
    expect(await revokedAt(fixture.db, 'tok_web')).not.toBeNull();
    const [event] = await auditEvents(fixture.db);
    expect(event).toMatchObject({
      eventType: 'workload.update',
      actorType: 'user',
      targetId: 'wl_web',
    });
    expect(event?.payload).toMatchObject({ name: 'Storefront', sessionsRevoked: true });
  });

  it('skips the audit row of an edit whose workload was deleted mid-flight', async () => {
    hooks.beforeBatch = () => fixture.sqliteDb.exec("DELETE FROM workloads WHERE id = 'wl_web'");

    await expect(
      run(updateWorkloadHandler({ workloadId: 'wl_web', name: 'Storefront' })),
    ).rejects.toThrow(WORKLOAD_NOT_FOUND_MESSAGE);
    expect(await auditEvents(fixture.db)).toEqual([]);
  });

  it('bumps the authorization version when sessions are revoked on request', async () => {
    await expect(run(revokeWorkloadSessionsHandler({ workloadId: 'wl_web' }))).resolves.toEqual({
      revoked: 1,
    });

    expect((await workloadRow())?.authVersion).toBe(1);
  });

  it('refuses a workload that a concurrent request pushed over the limit with the capacity guard', async () => {
    hooks.beforeBatch = () =>
      fixture.sqliteDb
        .prepare(
          `INSERT INTO workloads (id, name, provider, claims_json, subject_owner_id, subject_id, audience)
           WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
           SELECT 'wl_fill' || i, 'Filler ' || i, 'github', '{"repository":"fill/repo"}', 'o', 'f' || i, 'fill-aud' FROM n`,
        )
        .run(MAX_WORKLOADS - 1);

    await expect(
      run(
        createWorkloadHandler({
          provider: 'vercel',
          name: 'Late',
          claims: { ...vercelClaims, project_id: 'prj_late' },
          subjectOwnerLabel: 'acme',
          subjectLabel: 'late',
        }),
      ),
    ).rejects.toThrow(`Tarlane supports at most ${MAX_WORKLOADS} workloads.`);
    const total = parseCountRow(
      fixture.sqliteDb.prepare('SELECT count(*) AS n FROM workloads').get(),
    );
    expect(total.n).toBe(MAX_WORKLOADS);
    expect(await auditEvents(fixture.db)).toEqual([]);
  });
});

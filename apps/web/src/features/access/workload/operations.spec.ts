import type { WebServices } from '@/server/runtime/layer.server.ts';
import type { CookieJar, RecordedHeaders } from '@/server/runtime/request.server.ts';
import type { HandlerError } from '@/server/runtime/thrown.server.ts';
import type { TestServicesRuntime } from '@/test/runtime.ts';
import type { RegistryManagementFixture, RegistryManagementTestDb } from '@/test/test-utils.ts';

import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { toThrown } from '@/server/runtime/thrown.server.ts';
import { createUnusedD1 } from '@/test/bindings.ts';
import { makeTestServicesRuntime, runTest, runWithLayer, testLayer } from '@/test/runtime.ts';
import {
  createRegistryManagementFixture,
  seedRegistryPackage,
  seedRegistryUser,
  seedRows,
} from '@/test/test-utils.ts';
import * as schema from '@tarlane/db';
import { Database, makeDatabase } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { MAX_GRANTS_PER_WORKLOAD } from '@tarlane/trusted-publishing';
import { Effect, Exit, Layer, Schema } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import {
  createWorkloadGrantHandler,
  deleteWorkloadGrantHandler,
  getOrganizationWorkloadGrantsHandler,
  getPackageWorkloadGrantsHandler,
  getWorkloadGrantCandidatesHandler,
  getWorkloadGrantsHandler,
  getWorkloadGrantTargetsHandler,
  updateWorkloadGrantHandler,
} from './operations.server.ts';

const parseJsonObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const parseAuditRows = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ eventType: Schema.String, payloadJson: Schema.String })),
);

const serverFunctionMocks = {
  user: {
    id: 'operator-a',
    email: 'operator@example.com',
    displayName: null,
    role: 'admin' as 'admin' | 'member',
  },
};

/**
 * Switches the signed-in user for the next operation calls.
 */
function actAs(id: string, role: 'admin' | 'member' = 'member') {
  serverFunctionMocks.user.id = id;
  serverFunctionMocks.user.email =
    id === 'operator-a' ? 'operator@example.com' : `${id}@example.com`;
  serverFunctionMocks.user.role = role;
}

/**
 * Inserts a workload row directly.
 */
async function seedWorkload(
  db: RegistryManagementTestDb,
  input: { id: string; provider?: 'github' | 'vercel'; enabled?: number; name?: string },
): Promise<void> {
  const provider = input.provider ?? 'github';
  const suffix = input.id.replaceAll(/[^A-Za-z0-9]/g, '');
  await runSql(
    db`INSERT INTO "workloads" ${db.insert({
      id: input.id,
      name: input.name ?? input.id,
      provider,
      claimsJson:
        provider === 'github'
          ? JSON.stringify({ repository: `acme/${suffix}` })
          : JSON.stringify({
              owner_id: 'team_acme',
              project_id: `prj_${suffix}`,
              environments: ['production'],
            }),
      subjectOwnerId: provider === 'github' ? '42' : 'team_acme',
      subjectId: provider === 'github' ? suffix : `prj_${suffix}`,
      subjectOwnerLabel: 'acme',
      subjectLabel: suffix,
      audience: 'npm:registry.example.com',
      enabled: input.enabled ?? 1,
    })}`,
  );
}

/**
 * Inserts a live OIDC session token linked to a workload.
 */
async function seedSession(
  db: RegistryManagementTestDb,
  tokenId: string,
  workloadId: string,
): Promise<void> {
  const expiresAt = Math.floor(Date.now() / 1000) + 900;
  await runSql(
    db`INSERT INTO "npm_tokens" ${db.insert({
      id: tokenId,
      name: tokenId,
      tokenPrefix: `prefix-${tokenId}`,
      tokenHash: `hash-${tokenId}`,
      tokenMask: `mask-${tokenId}`,
      ownerUserId: null,
      kind: 'oidc_session',
      expiresAt,
    })}`,
  );
  await runSql(
    db`INSERT INTO "npm_oidc_sessions" ${db.insert({
      tokenId,
      provider: 'github',
      providerSubjectHash: 'hash',
      repository: 'acme/widget',
      expiresAt,
    })}`,
  );
  await runSql(db`INSERT INTO "npm_oidc_session_workloads" ${db.insert({ tokenId, workloadId })}`);
}

const pad3 = (index: number) => String(index).padStart(3, '0');

type PendingHookState = {
  pending: (() => void) | null;
};

function editGrantAllowStage(allowStage: boolean) {
  return updateWorkloadGrantHandler({
    grantId: 'wg_0',
    permission: 'publish',
    actions: { allowPublish: true, allowStage, allowDistTag: false },
  }).pipe(Effect.provide(CurrentUser.layerTest({ ...serverFunctionMocks.user })));
}

/**
 * One workload with a grant on `solo` and a live session, behind a D1 driver whose next batch first
 * runs `pending` (the competing writer).
 */
function setupGrantRaceTest(grant: 'read' | 'publish') {
  const fixture = createRegistryManagementFixture();
  const sqlite = fixture.sqliteDb;
  sqlite.exec(
    "INSERT INTO users (id, email, role) VALUES ('operator-a', 'operator@example.com', 'admin')",
  );
  sqlite.exec("INSERT INTO npm_packages (name, normalized_name) VALUES ('solo', 'solo')");
  sqlite.exec(`INSERT INTO workloads (id, name, provider, claims_json, subject_owner_id, subject_id, audience)
    VALUES ('wl_a', 'Workload A', 'github', '{}', 'owner', 'a', 'aud')`);
  sqlite.exec(
    grant === 'read'
      ? "INSERT INTO npm_workload_grants (id, workload_id, package_name, permission) VALUES ('wg_a', 'wl_a', 'solo', 'read')"
      : "INSERT INTO npm_workload_grants (id, workload_id, package_name, permission, allow_publish) VALUES ('wg_a', 'wl_a', 'solo', 'publish', 1)",
  );
  const expiresAt = Math.floor(Date.now() / 1000) + 900;
  sqlite
    .prepare(`INSERT INTO npm_tokens (id, name, token_prefix, token_hash, token_mask, kind, expires_at)
      VALUES ('tok_a', 'tok_a', 'prefix-a', 'hash-a', 'mask-a', 'oidc_session', ?)`)
    .run(expiresAt);
  sqlite
    .prepare(`INSERT INTO npm_oidc_sessions (token_id, provider, provider_subject_hash, repository, expires_at)
      VALUES ('tok_a', 'github', 'hash', 'acme/widget', ?)`)
    .run(expiresAt);
  sqlite.exec(
    "INSERT INTO npm_oidc_session_workloads (token_id, workload_id) VALUES ('tok_a', 'wl_a')",
  );
  const state: PendingHookState = { pending: null };
  const originalBatch = fixture.db.config.db.batch.bind(fixture.db.config.db);
  vi.spyOn(fixture.db.config.db, 'batch').mockImplementation((statements) => {
    const hook = state.pending;
    state.pending = null;
    hook?.();
    return originalBatch(statements);
  });
  const runtime = makeTestServicesRuntime({ db: fixture.db });
  const edit = (actions: { allowPublish: boolean; allowStage: boolean; allowDistTag: boolean }) =>
    runtime.runPromise(
      updateWorkloadGrantHandler({ grantId: 'wg_a', permission: 'publish', actions }).pipe(
        Effect.provide(CurrentUser.layerTest({ ...serverFunctionMocks.user })),
      ),
    );
  const editFailure = (actions: {
    allowPublish: boolean;
    allowStage: boolean;
    allowDistTag: boolean;
  }) =>
    runtime.runPromise(
      updateWorkloadGrantHandler({ grantId: 'wg_a', permission: 'publish', actions }).pipe(
        Effect.provide(CurrentUser.layerTest({ ...serverFunctionMocks.user })),
        Effect.flip,
      ),
    );
  const remove = () =>
    runtime.runPromise(
      deleteWorkloadGrantHandler({ grantId: 'wg_a' }).pipe(
        Effect.provide(CurrentUser.layerTest({ ...serverFunctionMocks.user })),
      ),
    );
  const revoked = () =>
    sqlite.prepare("SELECT revoked_at AS revokedAt FROM npm_tokens WHERE id = 'tok_a'").get();
  const audit = () =>
    sqlite
      .prepare('SELECT event_type AS eventType, payload_json AS payloadJson FROM audit_logs')
      .all();
  const dispose = async () => {
    await runtime.dispose();
    fixture.close();
  };
  return { sqlite, state, edit, editFailure, remove, revoked, audit, dispose };
}

/**
 * Whether a token has been revoked.
 */
async function isRevoked(db: RegistryManagementTestDb, tokenId: string): Promise<boolean> {
  const row = await runSql(
    Sql.readFirst(
      schema.tokens,
      db`SELECT *
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${tokenId}`,
    ),
  );
  return row?.revokedAt !== null && row?.revokedAt !== undefined;
}

/**
 * Reads audit events in insertion order with parsed payloads.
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
    actorUserId: row.actorUserId,
    targetType: row.targetType,
    targetId: row.targetId,
    artifactKind: row.artifactKind,
    payload: parseJsonObject(row.payloadJson),
  }));
}

describe('npm workload grant functions', () => {
  let fixture: RegistryManagementFixture;
  let runtime: TestServicesRuntime;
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
  const getPackageWorkloadGrants = (input: { data: unknown }) =>
    run(getPackageWorkloadGrantsHandler(input.data));
  const getOrganizationWorkloadGrants = (input: { data: unknown }) =>
    run(getOrganizationWorkloadGrantsHandler(input.data));
  const getWorkloadGrants = (input: { data: unknown }) => run(getWorkloadGrantsHandler(input.data));
  const getWorkloadGrantCandidates = (input: { data: unknown }) =>
    run(getWorkloadGrantCandidatesHandler(input.data));
  const getWorkloadGrantTargets = (input: { data: unknown }) =>
    run(getWorkloadGrantTargetsHandler(input.data));
  const createWorkloadGrant = (input: { data: unknown }) =>
    run(createWorkloadGrantHandler(input.data));
  const updateWorkloadGrant = (input: { data: unknown }) =>
    run(updateWorkloadGrantHandler(input.data));
  const deleteWorkloadGrant = (input: { data: unknown }) =>
    run(deleteWorkloadGrantHandler(input.data));

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    runtime = makeTestServicesRuntime({ db: fixture.db });
    await seedRegistryUser(fixture.db, serverFunctionMocks.user);
    await Promise.all(
      ['pkg-owner', 'org-owner', 'maint', 'other'].map((id) =>
        seedRegistryUser(fixture.db, { id, email: `${id}@example.com`, role: 'member' }),
      ),
    );

    await runSql(
      fixture.db.batch(
        [
          {
            id: 'org-acme',
            slug: 'acme',
            scope: '@acme',
            displayName: 'Acme',
            createdAt: 100,
            updatedAt: 100,
          },
          {
            id: 'org-old',
            slug: 'old',
            scope: '@old',
            displayName: 'Old',
            status: 'archived',
            createdAt: 100,
            updatedAt: 100,
          },
        ].map((record) => fixture.db`INSERT INTO "npm_organizations" ${fixture.db.insert(record)}`),
      ),
    );
    await seedRegistryPackage(fixture.db, { packageName: '@acme/widget', scope: '@acme' });
    await seedRegistryPackage(fixture.db, { packageName: '@acme/other', scope: '@acme' });
    await seedRegistryPackage(fixture.db, { packageName: 'solo', scope: null });
    await runSql(
      fixture.db.batch(
        [
          { id: 'pgr_1', userId: 'pkg-owner', packageName: 'solo', role: 'owner' },
          { id: 'pgr_2', userId: 'org-owner', organizationId: 'org-acme', role: 'owner' },
          { id: 'pgr_3', userId: 'maint', packageName: 'solo', role: 'maintainer' },
          { id: 'pgr_4', userId: 'maint', organizationId: 'org-acme', role: 'maintainer' },
        ].map(
          (record) => fixture.db`INSERT INTO "npm_publish_grants" ${fixture.db.insert(record)}`,
        ),
      ),
    );
    await seedWorkload(fixture.db, { id: 'wl_gh', name: 'Release' });
    await seedWorkload(fixture.db, { id: 'wl_vercel', provider: 'vercel', name: 'Web' });
    await seedWorkload(fixture.db, { id: 'wl_off', enabled: 0, name: 'Off' });
    await seedSession(fixture.db, 'tok_gh', 'wl_gh');
    await seedSession(fixture.db, 'tok_vercel', 'wl_vercel');
  });

  afterEach(async () => {
    await runtime.dispose();
    fixture.close();
    actAs('operator-a', 'admin');
  });

  describe('grant target search', () => {
    it('lets administrators find packages and active organizations by substring, escaping wildcards', async () => {
      await expect(getWorkloadGrantTargets({ data: { query: 'ACME' } })).resolves.toEqual([
        { kind: 'organization', value: 'org-acme', label: '@acme' },
        { kind: 'package', value: '@acme/other', label: '@acme/other' },
        { kind: 'package', value: '@acme/widget', label: '@acme/widget' },
      ]);
      await expect(getWorkloadGrantTargets({ data: { query: 'old' } })).resolves.toEqual([]);
      await expect(getWorkloadGrantTargets({ data: { query: '%' } })).resolves.toEqual([]);
      await expect(getWorkloadGrantTargets({ data: {} })).resolves.toHaveLength(4);
    });

    it('finds long package names without a LIKE pattern, which D1 caps at 50 bytes', async () => {
      const long49 = `${'a'.repeat(30)}-${'b'.repeat(18)}`;
      const long100 = `${'c'.repeat(60)}-${'d'.repeat(39)}`;
      await seedRegistryPackage(fixture.db, { packageName: long49, scope: null });
      await seedRegistryPackage(fixture.db, { packageName: long100, scope: null });
      fixture.sqlStatements.length = 0;

      expect(long49).toHaveLength(49);
      expect(long100).toHaveLength(100);
      await expect(
        getWorkloadGrantTargets({ data: { query: long49.toUpperCase() } }),
      ).resolves.toEqual([{ kind: 'package', value: long49, label: long49 }]);
      await expect(getWorkloadGrantTargets({ data: { query: long100 } })).resolves.toEqual([
        { kind: 'package', value: long100, label: long100 },
      ]);
      await expect(getWorkloadGrantTargets({ data: { query: `${long100}x` } })).rejects.toThrow(
        'Expected',
      );
      expect(fixture.sqlStatements.filter((statement) => /\blike\b/iu.test(statement))).toEqual([]);

      actAs('org-owner', 'member');
      await expect(getWorkloadGrantTargets({ data: { query: 'widget' } })).resolves.toEqual([
        { kind: 'package', value: '@acme/widget', label: '@acme/widget' },
      ]);
      expect(fixture.sqlStatements.filter((statement) => /\blike\b/iu.test(statement))).toEqual([]);
    });

    it('shows other users only targets they own', async () => {
      actAs('pkg-owner', 'member');
      await expect(getWorkloadGrantTargets({ data: {} })).resolves.toEqual([
        { kind: 'package', value: 'solo', label: 'solo' },
      ]);
      actAs('org-owner', 'member');
      await expect(getWorkloadGrantTargets({ data: {} })).resolves.toEqual([
        { kind: 'organization', value: 'org-acme', label: '@acme' },
        { kind: 'package', value: '@acme/other', label: '@acme/other' },
        { kind: 'package', value: '@acme/widget', label: '@acme/widget' },
      ]);
      actAs('maint', 'member');
      await expect(getWorkloadGrantTargets({ data: {} })).resolves.toEqual([]);
    });

    it('stays within D1 bound parameters for users owning many packages and organizations', async () => {
      const orgs = Array.from({ length: 110 }, (_, index) => ({
        id: `org-many-${pad3(index)}`,
        slug: `many${pad3(index)}`,
        scope: `@many${pad3(index)}`,
        displayName: `Many ${pad3(index)}`,
        createdAt: 100,
        updatedAt: 100,
      }));
      await seedRows(fixture.db, 'npm_organizations', orgs);
      // One organization the user does not own, and packages under every scope.
      await runSql(
        fixture.db`INSERT INTO "npm_organizations" ${fixture.db.insert({
          id: 'org-many-x',
          slug: 'manyx',
          scope: '@manyx',
          displayName: 'X',
          createdAt: 100,
          updatedAt: 100,
        })}`,
      );
      await Promise.all(
        [...orgs, { scope: '@manyx' }].map((org) =>
          seedRegistryPackage(fixture.db, {
            packageName: `${org.scope}/pkg`,
            scope: org.scope,
          }),
        ),
      );

      await Promise.all(
        Array.from({ length: 110 }, (_, index) =>
          seedRegistryPackage(fixture.db, { packageName: `own-${pad3(index)}`, scope: null }),
        ),
      );

      await seedRegistryPackage(fixture.db, { packageName: 'own-10x', scope: null });
      await runSql(
        fixture.db.batch(
          [
            ...orgs.map((org, index) => ({
              id: `pgr_org_${pad3(index)}`,
              userId: 'other',
              organizationId: org.id,
              role: 'owner' as const,
            })),
            ...Array.from({ length: 110 }, (_, index) => ({
              id: `pgr_pkg_${pad3(index)}`,
              userId: 'other',
              packageName: `own-${pad3(index)}`,
              role: 'owner' as const,
            })),
          ].map(
            (record) => fixture.db`INSERT INTO "npm_publish_grants" ${fixture.db.insert(record)}`,
          ),
        ),
      );

      actAs('other', 'member');
      await expect(getWorkloadGrantTargets({ data: { query: 'own-10' } })).resolves.toEqual(
        Array.from({ length: 10 }, (_, index) => ({
          kind: 'package',
          value: `own-10${index}`,
          label: `own-10${index}`,
        })),
      );
      await expect(getWorkloadGrantTargets({ data: { query: '@many10' } })).resolves.toEqual([
        ...Array.from({ length: 10 }, (_, index) => ({
          kind: 'organization',
          value: `org-many-10${index}`,
          label: `@many10${index}`,
        })),
        ...Array.from({ length: 10 }, (_, index) => ({
          kind: 'package',
          value: `@many10${index}/pkg`,
          label: `@many10${index}/pkg`,
        })),
      ]);
      await expect(getWorkloadGrantTargets({ data: { query: 'manyx' } })).resolves.toEqual([]);
      await expect(getWorkloadGrantTargets({ data: {} })).resolves.toHaveLength(50);
    });
  });

  describe('role matrix', () => {
    it.each([
      ['operator-a', 'admin', 'solo'],
      ['pkg-owner', 'member', 'solo'],
      ['org-owner', 'member', '@acme/widget'],
    ] as const)('allows %s (%s) to grant on package %s', async (userId, role, packageName) => {
      actAs(userId, role);

      await expect(
        createWorkloadGrant({
          data: { workloadId: 'wl_gh', packageName, permission: 'read' },
        }),
      ).resolves.toMatchObject({ created: true });
    });

    it.each([
      ['maint', 'member', 'solo'],
      ['other', 'member', 'solo'],
      ['org-owner', 'member', 'solo'],
      ['pkg-owner', 'member', '@acme/widget'],
      ['maint', 'member', '@acme/widget'],
    ] as const)('denies %s (%s) from granting on package %s', async (userId, role, packageName) => {
      actAs(userId, role);

      await expect(
        createWorkloadGrant({
          data: { workloadId: 'wl_gh', packageName, permission: 'read' },
        }),
      ).rejects.toThrow('Only administrators and owners of this package can manage its access.');
      expect(
        await runSql(
          Sql.readRows(
            schema.npmWorkloadGrants,
            fixture.db`SELECT *
FROM "npm_workload_grants"`,
          ),
        ),
      ).toHaveLength(0);
      expect(await isRevoked(fixture.db, 'tok_gh')).toBe(false);
    });

    it.each([
      ['operator-a', 'admin'],
      ['org-owner', 'member'],
    ] as const)('allows %s (%s) to grant on an organization', async (userId, role) => {
      actAs(userId, role);

      await expect(
        createWorkloadGrant({
          data: { workloadId: 'wl_gh', organizationId: 'org-acme', permission: 'read' },
        }),
      ).resolves.toMatchObject({ created: true });
    });

    it.each([
      ['pkg-owner', 'member'],
      ['maint', 'member'],
      ['other', 'member'],
    ] as const)('denies %s (%s) from granting on an organization', async (userId, role) => {
      actAs(userId, role);

      await expect(
        createWorkloadGrant({
          data: { workloadId: 'wl_gh', organizationId: 'org-acme', permission: 'read' },
        }),
      ).rejects.toThrow(
        'Only administrators and owners of this organization can manage its access.',
      );
    });

    it('lets package owners manage package grants but not organization grants covering the package', async () => {
      await runSql(
        fixture.db.batch(
          [
            { id: 'wg_org', workloadId: 'wl_gh', organizationId: 'org-acme', permission: 'read' },
            { id: 'wg_solo', workloadId: 'wl_gh', packageName: 'solo', permission: 'read' },
          ].map(
            (record) => fixture.db`INSERT INTO "npm_workload_grants" ${fixture.db.insert(record)}`,
          ),
        ),
      );
      actAs('pkg-owner');

      await expect(
        updateWorkloadGrant({ data: { grantId: 'wg_solo', permission: 'publish' } }),
      ).resolves.toEqual({
        ok: true,
        updated: true,
      });
      await expect(
        updateWorkloadGrant({ data: { grantId: 'wg_org', permission: 'publish' } }),
      ).rejects.toThrow('organization can manage its access');
      await expect(deleteWorkloadGrant({ data: { grantId: 'wg_org' } })).rejects.toThrow(
        'organization can manage its access',
      );
      actAs('maint');
      await expect(deleteWorkloadGrant({ data: { grantId: 'wg_solo' } })).rejects.toThrow(
        'package can manage its access',
      );
      actAs('org-owner');
      await expect(deleteWorkloadGrant({ data: { grantId: 'wg_org' } })).resolves.toEqual({
        ok: true,
        deleted: true,
      });
    });

    it('lets members view grant lists but not candidates', async () => {
      await runSql(
        fixture.db.batch(
          [
            { id: 'wg_org', workloadId: 'wl_gh', organizationId: 'org-acme', permission: 'read' },
            {
              id: 'wg_widget',
              workloadId: 'wl_vercel',
              packageName: '@acme/widget',
              permission: 'read',
              grantedByUserId: 'pkg-owner',
            },
            {
              id: 'wg_solo',
              workloadId: 'wl_gh',
              packageName: 'solo',
              permission: 'publish',
              allowStage: 1,
            },
          ].map(
            (record) => fixture.db`INSERT INTO "npm_workload_grants" ${fixture.db.insert(record)}`,
          ),
        ),
      );
      actAs('other');

      const packageGrants = await getPackageWorkloadGrants({
        data: { packageName: '@acme/widget' },
      });
      expect(packageGrants.map((grant) => grant.id)).toEqual(['wg_org', 'wg_widget']);
      expect(packageGrants[0]).toMatchObject({
        workloadName: 'Release',
        workloadProvider: 'github',
        workloadEnabled: true,
        workloadIdentityLabel: 'acme/wlgh',
        organizationScope: '@acme',
        organizationName: 'Acme',
        organizationArchived: false,
        packageName: null,
      });
      expect(packageGrants[1]).toMatchObject({
        grantedByLabel: 'pkg-owner@example.com',
        packageName: '@acme/widget',
      });
      expect(
        (await getOrganizationWorkloadGrants({ data: { organizationId: 'org-acme' } })).map(
          (grant) => grant.id,
        ),
      ).toEqual(['wg_org']);
      const workloadGrants = await getWorkloadGrants({ data: { workloadId: 'wl_gh' } });
      expect(workloadGrants.map((grant) => grant.id)).toEqual(['wg_org', 'wg_solo']);
      expect(workloadGrants[1]).toMatchObject({
        permission: 'publish',
        actions: { allowPublish: false, allowStage: true, allowDistTag: false },
      });
      await expect(getWorkloadGrantCandidates({ data: { packageName: 'solo' } })).rejects.toThrow(
        'package can manage its access',
      );
    });
  });

  it('creates a grant with an audit event and keeps live tokens valid', async () => {
    const result = await createWorkloadGrant({
      data: { workloadId: 'wl_gh', packageName: 'solo', permission: 'publish' },
    });
    expect(result).toMatchObject({
      id: expect.stringMatching(/^wg_[A-Za-z0-9]{21}$/),
      created: true,
    });
    const row = await runSql(
      Sql.readFirst(
        schema.npmWorkloadGrants,
        fixture.db`SELECT *
FROM "npm_workload_grants"`,
      ),
    );
    expect(row).toMatchObject({
      workloadId: 'wl_gh',
      packageName: 'solo',
      permission: 'publish',
      allowPublish: 1,
      allowStage: 1,
      allowDistTag: 0,
      grantedByUserId: 'operator-a',
    });
    expect(await isRevoked(fixture.db, 'tok_gh')).toBe(false);
    expect(await isRevoked(fixture.db, 'tok_vercel')).toBe(false);
    const [event] = await auditEvents(fixture.db);
    expect(event).toMatchObject({
      eventType: 'npm.workload_grant.create',
      actorUserId: 'operator-a',
      targetType: 'artifact',
      targetId: 'solo',
      artifactKind: 'npm_package',
    });
    expect(event?.payload).toEqual({
      grantId: result.id,
      workloadId: 'wl_gh',
      workloadName: 'Release',
      provider: 'github',
      packageName: 'solo',
      organizationId: null,
      organizationScope: null,
      permission: 'publish',
      actions: { allowPublish: true, allowStage: true, allowDistTag: false },
    });
  });

  it('stores explicit publish actions and no actions for read grants', async () => {
    await createWorkloadGrant({
      data: {
        workloadId: 'wl_gh',
        organizationId: 'org-acme',
        permission: 'publish',
        actions: { allowPublish: false, allowStage: true, allowDistTag: true },
      },
    });
    await createWorkloadGrant({
      data: {
        workloadId: 'wl_gh',
        packageName: 'solo',
        permission: 'read',
        actions: { allowPublish: true, allowStage: true, allowDistTag: true },
      },
    });

    const rows = await runSql(
      Sql.readRows(
        schema.npmWorkloadGrants,
        fixture.db`SELECT *
FROM "npm_workload_grants"`,
      ),
    );
    expect(rows.find((row) => row.organizationId === 'org-acme')).toMatchObject({
      allowPublish: 0,
      allowStage: 1,
      allowDistTag: 1,
    });
    expect(rows.find((row) => row.packageName === 'solo')).toMatchObject({
      permission: 'read',
      allowPublish: 0,
      allowStage: 0,
      allowDistTag: 0,
    });
    const events = await auditEvents(fixture.db);
    expect(events.find((event) => event.targetType === 'organization')).toMatchObject({
      targetId: 'org-acme',
    });
    await expect(
      createWorkloadGrant({
        data: {
          workloadId: 'wl_gh',
          packageName: '@acme/other',
          permission: 'publish',
          actions: { allowPublish: false, allowStage: false, allowDistTag: false },
        },
      }),
    ).rejects.toThrow('Choose at least one npm permission for publish access.');
  });

  it('refuses publish access for Vercel workloads on create and update', async () => {
    await expect(
      createWorkloadGrant({
        data: { workloadId: 'wl_vercel', packageName: 'solo', permission: 'publish' },
      }),
    ).rejects.toThrow('Vercel workloads can only receive read access.');
    const { id } = await createWorkloadGrant({
      data: { workloadId: 'wl_vercel', packageName: 'solo', permission: 'read' },
    });
    await expect(
      updateWorkloadGrant({ data: { grantId: id, permission: 'publish' } }),
    ).rejects.toThrow('Vercel workloads can only receive read access.');
    const row = await runSql(
      Sql.readFirst(
        schema.npmWorkloadGrants,
        fixture.db`SELECT *
FROM "npm_workload_grants"`,
      ),
    );
    expect(row?.permission).toBe('read');
  });

  it('refuses archived organizations, disabled workloads, and unknown targets', async () => {
    await expect(
      createWorkloadGrant({
        data: { workloadId: 'wl_gh', organizationId: 'org-old', permission: 'read' },
      }),
    ).rejects.toThrow("Archived organizations can't receive new access grants.");
    await expect(
      createWorkloadGrant({
        data: { workloadId: 'wl_off', packageName: 'solo', permission: 'read' },
      }),
    ).rejects.toThrow("Disabled workloads can't receive new access grants.");
    await expect(
      createWorkloadGrant({
        data: { workloadId: 'wl_missing', packageName: 'solo', permission: 'read' },
      }),
    ).rejects.toThrow('Workload was not found.');
    await expect(
      createWorkloadGrant({
        data: { workloadId: 'wl_gh', packageName: 'ghost', permission: 'read' },
      }),
    ).rejects.toThrow('Package was not found.');
    await expect(
      createWorkloadGrant({
        data: { workloadId: 'wl_gh', organizationId: 'org-ghost', permission: 'read' },
      }),
    ).rejects.toThrow('Organization was not found.');
    await expect(
      createWorkloadGrant({
        data: {
          workloadId: 'wl_gh',
          packageName: 'solo',
          organizationId: 'org-acme',
          permission: 'read',
        },
      }),
    ).rejects.toThrow('Choose either a package or an organization.');
    expect(
      await runSql(
        Sql.readRows(
          schema.npmWorkloadGrants,
          fixture.db`SELECT *
FROM "npm_workload_grants"`,
        ),
      ),
    ).toHaveLength(0);
  });

  it('treats an identical grant as idempotent and a different one as a conflict', async () => {
    const first = await createWorkloadGrant({
      data: { workloadId: 'wl_gh', packageName: 'solo', permission: 'read' },
    });
    await expect(
      createWorkloadGrant({
        data: { workloadId: 'wl_gh', packageName: 'solo', permission: 'read' },
      }),
    ).resolves.toEqual({ id: first.id, created: false });
    await expect(
      createWorkloadGrant({
        data: { workloadId: 'wl_gh', packageName: 'solo', permission: 'publish' },
      }),
    ).rejects.toThrow('This workload already has read access; change it instead.');
    expect(await auditEvents(fixture.db)).toHaveLength(1);
  });

  it('limits a package to ten workloads with publish access', async () => {
    const bulkIndices = Array.from({ length: 10 }, (_, index) => index);
    await Promise.all(
      bulkIndices.map((index) => seedWorkload(fixture.db, { id: `wl_bulk${index}` })),
    );
    await seedRows(
      fixture.db,
      'npm_workload_grants',
      bulkIndices.map((index) => ({
        id: `wg_bulk${index}`,
        workloadId: `wl_bulk${index}`,
        packageName: 'solo',
        permission: 'publish' as const,
        allowPublish: 1,
      })),
    );

    await expect(
      createWorkloadGrant({
        data: { workloadId: 'wl_gh', packageName: 'solo', permission: 'publish' },
      }),
    ).rejects.toThrow(
      'A package can have at most 10 workloads with publish access, including disabled workloads.',
    );
    const read = await createWorkloadGrant({
      data: { workloadId: 'wl_gh', packageName: 'solo', permission: 'read' },
    });
    await expect(
      updateWorkloadGrant({ data: { grantId: read.id, permission: 'publish' } }),
    ).rejects.toThrow(
      'A package can have at most 10 workloads with publish access, including disabled workloads.',
    );
  });

  it('refuses a grant on a workload that already holds the maximum, also when a concurrent request fills it', async () => {
    await seedRegistryPackage(fixture.db, { packageName: 'late', scope: null });
    await seedRegistryPackage(fixture.db, { packageName: 'late2', scope: null });
    const fillIndices = Array.from({ length: MAX_GRANTS_PER_WORKLOAD - 1 }, (_, index) => index);
    await Promise.all(
      fillIndices.map((index) =>
        seedRegistryPackage(fixture.db, { packageName: `fill-${index}`, scope: null }),
      ),
    );
    await seedRows(
      fixture.db,
      'npm_workload_grants',
      fillIndices.map((index) => ({
        id: `wg_fill${index}`,
        workloadId: 'wl_gh',
        packageName: `fill-${index}`,
        permission: 'read' as const,
      })),
    );
    // The workload has room for one more. A concurrent request takes the slot after this one
    // checked.
    const originalBatch = fixture.db.config.db.batch.bind(fixture.db.config.db);
    let raced = false;
    const spy = vi.spyOn(fixture.db.config.db, 'batch').mockImplementation((statements) => {
      if (!raced) {
        raced = true;
        fixture.sqliteDb
          .prepare(
            `INSERT INTO npm_workload_grants (id, workload_id, package_name, permission)
             VALUES ('wg_racer', 'wl_gh', 'late2', 'read')`,
          )
          .run();
      }

      return originalBatch(statements);
    });
    try {
      await expect(
        createWorkloadGrant({
          data: { workloadId: 'wl_gh', packageName: 'late', permission: 'read' },
        }),
      ).rejects.toThrow(`A workload can hold at most ${MAX_GRANTS_PER_WORKLOAD} grants.`);
    } finally {
      spy.mockRestore();
    }

    const held = await runSql(
      Sql.readRows(
        schema.npmWorkloadGrants,
        fixture.db`SELECT *
FROM "npm_workload_grants"
WHERE "npm_workload_grants"."workload_id" = ${'wl_gh'}`,
      ),
    );
    expect(held).toHaveLength(MAX_GRANTS_PER_WORKLOAD);
    await expect(
      createWorkloadGrant({
        data: { workloadId: 'wl_gh', packageName: 'late', permission: 'read' },
      }),
    ).rejects.toThrow(`A workload can hold at most ${MAX_GRANTS_PER_WORKLOAD} grants.`);
  });

  it('changes a read grant to publish with an audit event naming the previous permission', async () => {
    const { id } = await createWorkloadGrant({
      data: { workloadId: 'wl_gh', packageName: 'solo', permission: 'read' },
    });
    await seedSession(fixture.db, 'tok_gh_2', 'wl_gh');

    await expect(
      updateWorkloadGrant({
        data: {
          grantId: id,
          permission: 'publish',
          actions: { allowPublish: false, allowStage: true, allowDistTag: false },
        },
      }),
    ).resolves.toEqual({ ok: true, updated: true });

    expect(await isRevoked(fixture.db, 'tok_gh_2')).toBe(true);
    const row = await runSql(
      Sql.readFirst(
        schema.npmWorkloadGrants,
        fixture.db`SELECT *
FROM "npm_workload_grants"`,
      ),
    );
    expect(row).toMatchObject({
      permission: 'publish',
      allowPublish: 0,
      allowStage: 1,
      allowDistTag: 0,
    });
    const events = await auditEvents(fixture.db);
    expect(events[1]).toMatchObject({ eventType: 'npm.workload_grant.update', targetId: 'solo' });
    expect(events[1]?.payload).toMatchObject({
      grantId: id,
      permission: 'publish',
      actions: { allowPublish: false, allowStage: true, allowDistTag: false },
      previous: {
        permission: 'read',
        actions: { allowPublish: false, allowStage: false, allowDistTag: false },
      },
    });
    await expect(
      updateWorkloadGrant({
        data: {
          grantId: id,
          permission: 'publish',
          actions: { allowPublish: false, allowStage: true, allowDistTag: false },
        },
      }),
    ).resolves.toEqual({ ok: true, updated: false });
    await expect(
      updateWorkloadGrant({ data: { grantId: 'wg_missing', permission: 'read' } }),
    ).rejects.toThrow('Grant was not found.');
  });

  it('deletes a grant with an audit event and token revocation', async () => {
    await runSql(
      fixture.db`INSERT INTO "npm_workload_grants" ${fixture.db.insert({ id: 'wg_solo', workloadId: 'wl_vercel', packageName: 'solo', permission: 'read' })}`,
    );

    await expect(deleteWorkloadGrant({ data: { grantId: 'wg_solo' } })).resolves.toEqual({
      ok: true,
      deleted: true,
    });

    expect(
      await runSql(
        Sql.readRows(
          schema.npmWorkloadGrants,
          fixture.db`SELECT *
FROM "npm_workload_grants"`,
        ),
      ),
    ).toHaveLength(0);
    expect(await isRevoked(fixture.db, 'tok_vercel')).toBe(true);
    expect(await isRevoked(fixture.db, 'tok_gh')).toBe(false);
    const [event] = await auditEvents(fixture.db);
    expect(event).toMatchObject({ eventType: 'npm.workload_grant.delete', targetId: 'solo' });
    expect(event?.payload).toMatchObject({
      grantId: 'wg_solo',
      workloadId: 'wl_vercel',
      provider: 'vercel',
    });
    await expect(deleteWorkloadGrant({ data: { grantId: 'wg_solo' } })).resolves.toEqual({
      ok: true,
      deleted: false,
    });
  });

  it('offers enabled workloads without a grant on the target as candidates', async () => {
    await runSql(
      fixture.db`INSERT INTO "npm_workload_grants" ${fixture.db.insert({ id: 'wg_solo', workloadId: 'wl_gh', packageName: 'solo', permission: 'read' })}`,
    );
    actAs('pkg-owner');

    await expect(getWorkloadGrantCandidates({ data: { packageName: 'solo' } })).resolves.toEqual([
      {
        id: 'wl_vercel',
        name: 'Web',
        provider: 'vercel',
        identityLabel: 'acme/wlvercel',
        origin: 'dashboard',
        supportsPublish: false,
      },
    ]);
    actAs('org-owner');
    const candidates = await getWorkloadGrantCandidates({ data: { organizationId: 'org-acme' } });
    expect(candidates.map((candidate) => [candidate.id, candidate.supportsPublish])).toEqual([
      ['wl_gh', true],
      ['wl_vercel', false],
    ]);
  });
});

describe('publisher capacity through the D1 driver', () => {
  it('refuses a stale publisher edit after a downgrade and replacement fill the slot', async () => {
    const fixture = createRegistryManagementFixture();
    const sqlite = fixture.sqliteDb;
    sqlite.exec(
      "INSERT INTO users (id, email, role) VALUES ('operator-a', 'operator@example.com', 'admin')",
    );
    sqlite.exec("INSERT INTO npm_packages (name, normalized_name) VALUES ('solo', 'solo')");
    const publisherLimit = 10;
    for (let index = 0; index <= publisherLimit; index += 1) {
      sqlite
        .prepare(`INSERT INTO workloads (id, name, provider, claims_json, subject_owner_id, subject_id, audience)
        VALUES (?, ?, 'github', '{}', 'owner', ?, 'aud')`)
        .run(`wl_${index}`, `Workload ${index}`, `${index}`);
      if (index < publisherLimit) {
        sqlite
          .prepare(`INSERT INTO npm_workload_grants
          (id, workload_id, package_name, permission, allow_publish) VALUES (?, ?, 'solo', 'publish', 1)`)
          .run(`wg_${index}`, `wl_${index}`);
      }
    }

    let pending: (() => void) | null = null;
    const originalBatch = fixture.db.config.db.batch.bind(fixture.db.config.db);
    vi.spyOn(fixture.db.config.db, 'batch').mockImplementation((statements) => {
      const hook = pending;
      pending = null;
      hook?.();
      return originalBatch(statements);
    });
    const runtime = makeTestServicesRuntime({ db: fixture.db });
    try {
      // An action-only edit remains valid at capacity while the grant is still publish.
      await expect(runtime.runPromise(editGrantAllowStage(true))).resolves.toEqual({
        ok: true,
        updated: true,
      });
      const auditBefore = sqlite.prepare('SELECT count(*) AS n FROM audit_logs').get();
      pending = () => {
        sqlite.exec(
          "UPDATE npm_workload_grants SET permission = 'read', allow_publish = 0, allow_stage = 0 WHERE id = 'wg_0'",
        );
        sqlite.exec(
          "INSERT INTO npm_workload_grants (id, workload_id, package_name, permission, allow_publish) VALUES ('wg_replacement', 'wl_10', 'solo', 'publish', 1)",
        );
      };
      const error = await runtime.runPromise(editGrantAllowStage(false).pipe(Effect.flip));
      expect(error).toMatchObject({
        reason: 'limit',
        message:
          'A package can have at most 10 workloads with publish access, including disabled workloads.',
      });
      expect(pending).toBeNull();
      expect(
        sqlite
          .prepare("SELECT count(*) AS n FROM npm_workload_grants WHERE permission = 'publish'")
          .get(),
      ).toEqual({ n: publisherLimit });
      expect(
        sqlite.prepare("SELECT permission FROM npm_workload_grants WHERE id = 'wg_0'").get(),
      ).toEqual({
        permission: 'read',
      });
      expect(sqlite.prepare('SELECT count(*) AS n FROM audit_logs').get()).toEqual(auditBefore);
    } finally {
      await runtime.dispose();
      fixture.close();
    }
  });
});

describe('grant edits racing other writers through the D1 driver', () => {
  it('answers not found and writes nothing when the grant is deleted while an edit is in flight', async () => {
    const test = setupGrantRaceTest('read');
    try {
      test.state.pending = () =>
        test.sqlite.exec("DELETE FROM npm_workload_grants WHERE id = 'wg_a'");

      const error = await test.editFailure({
        allowPublish: true,
        allowStage: false,
        allowDistTag: false,
      });
      expect(error).toMatchObject({ reason: 'not_found', message: 'Grant was not found.' });
      expect(test.state.pending).toBeNull();
      expect(test.revoked()).toEqual({ revokedAt: null });
      expect(test.audit()).toEqual([]);
    } finally {
      await test.dispose();
    }
  });

  it('answers not found when the last workload is deleted with the grant while an edit is in flight', async () => {
    const test = setupGrantRaceTest('read');
    try {
      test.state.pending = () => test.sqlite.exec("DELETE FROM workloads WHERE id = 'wl_a'");

      const error = await test.editFailure({
        allowPublish: true,
        allowStage: false,
        allowDistTag: false,
      });
      expect(error).toMatchObject({ reason: 'not_found', message: 'Grant was not found.' });
      expect(test.state.pending).toBeNull();
      expect(test.audit()).toEqual([]);
      expect(test.sqlite.prepare('SELECT count(*) AS n FROM npm_workload_grants').get()).toEqual({
        n: 0,
      });
    } finally {
      await test.dispose();
    }
  });

  it('records the permission the edit actually replaced after a concurrent downgrade', async () => {
    const test = setupGrantRaceTest('publish');
    try {
      test.state.pending = () =>
        test.sqlite.exec(
          "UPDATE npm_workload_grants SET permission = 'read', allow_publish = 0 WHERE id = 'wg_a'",
        );

      await expect(
        test.edit({ allowPublish: false, allowStage: true, allowDistTag: false }),
      ).resolves.toEqual({
        ok: true,
        updated: true,
      });
      expect(test.state.pending).toBeNull();
      const rows = parseAuditRows(test.audit());
      expect(rows.map((row) => row.eventType)).toEqual(['npm.workload_grant.update']);
      expect(parseJsonObject(rows[0]?.payloadJson ?? '{}')).toEqual({
        grantId: 'wg_a',
        workloadId: 'wl_a',
        workloadName: 'Workload A',
        provider: 'github',
        packageName: 'solo',
        organizationId: null,
        organizationScope: null,
        permission: 'publish',
        actions: { allowPublish: false, allowStage: true, allowDistTag: false },
        previous: {
          permission: 'read',
          actions: { allowPublish: false, allowStage: false, allowDistTag: false },
        },
      });
      expect(
        test.sqlite
          .prepare(
            "SELECT permission, allow_stage AS allowStage FROM npm_workload_grants WHERE id = 'wg_a'",
          )
          .get(),
      ).toEqual({ permission: 'publish', allowStage: 1 });
      expect(test.revoked()).toEqual({ revokedAt: expect.any(Number) });
    } finally {
      await test.dispose();
    }
  });

  it('refuses to add publish access when the grant is narrowed and the workload disabled meanwhile', async () => {
    const test = setupGrantRaceTest('publish');
    try {
      // The edit only drops an action, so it adds nothing to the grant this request has read.
      test.sqlite.exec('UPDATE npm_workload_grants SET allow_stage = 1');

      test.state.pending = () =>
        test.sqlite.exec(
          "UPDATE npm_workload_grants SET permission = 'read', allow_publish = 0, allow_stage = 0; UPDATE workloads SET enabled = 0",
        );

      const error = await test.editFailure({
        allowPublish: true,
        allowStage: false,
        allowDistTag: false,
      });
      expect(error).toMatchObject({
        message: "Disabled workloads can't receive new access grants.",
      });
      expect(test.sqlite.prepare('SELECT permission FROM npm_workload_grants').get()).toEqual({
        permission: 'read',
      });
      expect(test.audit()).toEqual([]);
    } finally {
      await test.dispose();
    }
  });

  it('writes nothing for an edit that another request has just made', async () => {
    const test = setupGrantRaceTest('publish');
    try {
      test.state.pending = () =>
        test.sqlite.exec('UPDATE npm_workload_grants SET allow_publish = 0, allow_stage = 1');

      await test.edit({ allowPublish: false, allowStage: true, allowDistTag: false });

      expect(test.state.pending).toBeNull();
      expect(test.audit()).toEqual([]);
      expect(test.revoked()).toEqual({ revokedAt: null });
    } finally {
      await test.dispose();
    }
  });

  it('keeps sessions when another request has already deleted the grant', async () => {
    const test = setupGrantRaceTest('read');
    try {
      test.state.pending = () => test.sqlite.exec('DELETE FROM npm_workload_grants');

      await expect(test.remove()).resolves.toEqual({ ok: true, deleted: false });
      expect(test.state.pending).toBeNull();
      expect(test.revoked()).toEqual({ revokedAt: null });
    } finally {
      await test.dispose();
    }
  });

  it('rejects widening workload grants to publish on disabled workloads or archived organizations, and skips phantom delete audit rows', async () => {
    const fixture = createRegistryManagementFixture();
    try {
      await seedRegistryUser(fixture.db, {
        id: 'operator-a',
        email: 'operator@example.com',
        role: 'admin',
      });
      await seedRegistryPackage(fixture.db, { packageName: 'solo-pkg' });
      await runSql(
        fixture.db.batch([
          fixture.db`INSERT INTO "npm_organizations" ${fixture.db.insert({
            id: 'org-arch',
            slug: 'arch',
            scope: '@arch',
            displayName: 'Archived Org',
            status: 'archived',
            createdAt: 1,
            updatedAt: 1,
          })}`,
          fixture.db`INSERT INTO "workloads" ${fixture.db.insert({
            id: 'wl_disabled',
            name: 'Disabled WL',
            provider: 'github',
            claimsJson: '{"repository":"acme/repo","workflow":"ci.yml"}',
            subjectOwnerId: '1',
            subjectId: '2',
            audience: 'https://registry.example',
            enabled: 0,
            createdAt: 1,
            updatedAt: 1,
          })}`,
          fixture.db`INSERT INTO "workloads" ${fixture.db.insert({
            id: 'wl_enabled',
            name: 'Enabled WL',
            provider: 'github',
            claimsJson: '{"repository":"acme/repo","workflow":"ci.yml"}',
            subjectOwnerId: '1',
            subjectId: '3',
            audience: 'https://registry.example',
            enabled: 1,
            createdAt: 1,
            updatedAt: 1,
          })}`,
          fixture.db`INSERT INTO "npm_workload_grants" ${fixture.db.insert({
            id: 'wg_disabled',
            workloadId: 'wl_disabled',
            packageName: 'solo-pkg',
            permission: 'read',
            createdAt: 1,
            updatedAt: 1,
          })}`,
          fixture.db`INSERT INTO "npm_workload_grants" ${fixture.db.insert({
            id: 'wg_archived',
            workloadId: 'wl_enabled',
            organizationId: 'org-arch',
            permission: 'read',
            createdAt: 1,
            updatedAt: 1,
          })}`,
        ]),
      );

      const adminUser = {
        id: 'operator-a',
        email: 'operator@example.com',
        displayName: null,
        role: 'admin' as const,
      };
      await expect(
        runTest(updateWorkloadGrantHandler({ grantId: 'wg_disabled', permission: 'publish' }), {
          db: fixture.db,
          user: adminUser,
        }),
      ).rejects.toThrow("Disabled workloads can't receive new access grants.");

      await expect(
        runTest(updateWorkloadGrantHandler({ grantId: 'wg_archived', permission: 'publish' }), {
          db: fixture.db,
          user: adminUser,
        }),
      ).rejects.toThrow("Archived organizations can't receive new access grants.");

      // Concurrent delete before deleteBatch writes no phantom audit event.
      const base = makeDatabase(fixture.db, createUnusedD1());
      const racingDeleteDb = Layer.succeed(
        Database,
        Database.of({
          ...base,
          query: (operation, runQuery) =>
            operation === 'workloadGrants.deleteBatch'
              ? Effect.promise(() =>
                  runSql(
                    fixture.db`DELETE FROM "npm_workload_grants" WHERE "npm_workload_grants"."id" = ${'wg_disabled'}`,
                  ),
                ).pipe(Effect.andThen(base.query(operation, runQuery)))
              : base.query(operation, runQuery),
        }),
      );
      await expect(
        runWithLayer(
          deleteWorkloadGrantHandler({ grantId: 'wg_disabled' }),
          Layer.merge(testLayer({ db: fixture.db, user: adminUser }), racingDeleteDb),
        ),
      ).resolves.toEqual({ ok: true, deleted: false });

      const events = await runSql(
        Sql.readRows(schema.auditLogs, fixture.db`SELECT * FROM "audit_logs"`),
      );
      expect(events).toEqual([]);

      // Concurrent workload disable before createBatch aborts grant creation atomically.
      const racingDisableDb = Layer.succeed(
        Database,
        Database.of({
          ...base,
          query: (operation, runQuery) =>
            operation === 'workloadGrants.createBatch'
              ? Effect.promise(() =>
                  runSql(
                    fixture.db`UPDATE "workloads" SET "enabled" = ${0} WHERE "workloads"."id" = ${'wl_enabled'}`,
                  ),
                ).pipe(Effect.andThen(base.query(operation, runQuery)))
              : base.query(operation, runQuery),
        }),
      );
      await expect(
        runWithLayer(
          createWorkloadGrantHandler({
            workloadId: 'wl_enabled',
            packageName: 'solo-pkg',
            permission: 'read',
          }),
          Layer.merge(testLayer({ db: fixture.db, user: adminUser }), racingDisableDb),
        ),
      ).rejects.toThrow("Disabled workloads can't receive new access grants.");
    } finally {
      fixture.close();
    }
  });
});

import type { TestWebRuntime } from '@/test/runtime.ts';
import type { RegistryManagementFixture } from '@/test/test-utils.ts';

import { runDashboard } from '@/server/runtime/bridge.server.ts';
import { makeTestRuntime, testAdmin } from '@/test/runtime.ts';
import {
  createRegistryManagementFixture,
  seedPackageVersion,
  seedRegistryPackage,
  seedRegistryUser,
} from '@/test/test-utils.ts';
import * as schema from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const wire = vi.hoisted(() => ({ runtime: undefined as unknown }));

vi.mock('@/server/runtime/layer.server.ts', () => ({
  webRuntime: () => wire.runtime,
}));

const users = await import('@/features/users/operations.server.ts');
const packagesFns = await import('@/features/packages/operations.server.ts');
const registry = await import('@/features/registry/operations.server.ts');

const adminRequired = 'This action requires an administrator. Ask an admin to change your role.';
const member = {
  id: 'member-a',
  email: 'alice@example.com',
  displayName: null,
  role: 'member' as const,
};
const upstream = {
  id: 'npmjs',
  name: 'npmjs',
  url: 'https://registry.npmjs.org/',
  enabled: true,
  sortOrder: 100,
  requestTimeoutMs: 10_000,
  onError: 'stop' as const,
};

const everyCall = [
  ['getUserManagement', () => runDashboard(users.getUserManagementHandler())],
  [
    'createUser',
    () => runDashboard(users.createUserHandler({ email: 'c@example.com', displayName: '' })),
  ],
  [
    'updateUserProfile',
    () =>
      runDashboard(
        users.updateUserProfileHandler({ userId: 'u', email: 'c@example.com', displayName: '' }),
      ),
  ],
  [
    'updateUserRole',
    () => runDashboard(users.updateUserRoleHandler({ userId: 'u', role: 'admin' })),
  ],
  ['deleteUser', () => runDashboard(users.deleteUserHandler({ userId: 'u' }))],
  ['revokeUserSession', () => runDashboard(users.revokeUserSessionHandler({ sessionId: 's' }))],
  ['unlinkUserIdentity', () => runDashboard(users.unlinkUserIdentityHandler({ identityId: 'i' }))],
  [
    'revokeUserToken',
    () => runDashboard(users.revokeUserTokenHandler({ userId: 'u', tokenId: 't' })),
  ],
  [
    'createUserToken',
    () =>
      runDashboard(
        users.createUserTokenHandler({
          userId: 'u',
          name: 'n',
          description: '',
          packageTarget: '',
        }),
      ),
  ],
  [
    'setPackageVisibility',
    () =>
      runDashboard(
        packagesFns.setPackageVisibilityHandler({ packageName: 'solo', visibility: 'public' }),
      ),
  ],
  [
    'setDistTag',
    () =>
      runDashboard(
        packagesFns.setDistTagHandler({ packageName: 'solo', tag: 'next', version: '1.0.0' }),
      ),
  ],
  [
    'deleteDistTag',
    () => runDashboard(packagesFns.deleteDistTagHandler({ packageName: 'solo', tag: 'next' })),
  ],
  [
    'deprecatePackageVersion',
    () =>
      runDashboard(
        packagesFns.deprecatePackageVersionHandler({
          packageName: 'solo',
          version: '1.0.0',
          message: '',
        }),
      ),
  ],
  [
    'yankPackageVersion',
    () =>
      runDashboard(
        packagesFns.yankPackageVersionHandler({
          packageName: 'solo',
          version: '1.0.0',
          reason: 'r',
        }),
      ),
  ],
  [
    'purgePackage',
    () =>
      runDashboard(
        packagesFns.purgePackageHandler({ packageName: 'solo', version: '1.0.0', reason: 'r' }),
      ),
  ],
  ['getRegistryGuideConfig', () => runDashboard(registry.getRegistryGuideConfigHandler())],
  [
    'updateNpmPassthroughSettings',
    () =>
      runDashboard(
        registry.updateNpmPassthroughSettingsHandler({
          enabled: true,
          minReleaseAgeSeconds: 0,
          upstreams: [upstream],
        }),
      ),
  ],
  ['getAuditEvents', () => runDashboard(registry.getAuditEventsHandler({}))],
  ['getRegistryManagement', () => runDashboard(registry.getRegistryManagementHandler())],
  [
    'finishPackageYank',
    () =>
      runDashboard(packagesFns.finishPackageYankHandler({ packageName: 'solo', version: '1.0.0' })),
  ],
] as const;

describe('user, package and registry operations are wired to their handlers', () => {
  let fixture: RegistryManagementFixture;
  let runtime: TestWebRuntime | undefined;
  let seededStatements = 0;

  /**
   * Replaces the runtime the bridge runs handlers on.
   */
  function useRuntime(user: typeof testAdmin | typeof member | null) {
    runtime = makeTestRuntime({ db: fixture.db, user });
    wire.runtime = runtime;
  }

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    await seedRegistryUser(fixture.db, testAdmin);
    await seedRegistryUser(fixture.db, member);
    await seedRegistryPackage(fixture.db, { packageName: 'solo', scope: null });
    await seedPackageVersion(fixture.db, '1.0.0', { packageName: 'solo' });
    seededStatements = fixture.sqlStatements.length;
  });

  afterEach(async () => {
    await runtime?.dispose();
    runtime = undefined;
    fixture.close();
  });

  /**
   * Statements the handlers ran since the fixture was seeded.
   */
  const ran = () => fixture.sqlStatements.slice(seededStatements);

  it.each(everyCall)('%s redirects anonymous requests before any query', async (_name, call) => {
    useRuntime(null);

    await expect(call()).rejects.toMatchObject({ options: { to: '/login' } });
    expect(ran()).toEqual([]);
  });

  it.each([
    ['createUser', everyCall[1]],
    ['updateUserProfile of another user', everyCall[2]],
    ['updateUserRole', everyCall[3]],
    ['deleteUser', everyCall[4]],
    ['unlinkUserIdentity', everyCall[6]],
    ["revokeUserToken of another user's token", everyCall[7]],
    ['createUserToken for another user', everyCall[8]],
    ['purgePackage', everyCall[14]],
    ['updateNpmPassthroughSettings', everyCall[16]],
  ] as const)(
    '%s refuses members with the administrator message before any query',
    async (_name, [, call]) => {
      useRuntime(member);

      await expect(call()).rejects.toThrow(adminRequired);
      expect(ran()).toEqual([]);
    },
  );

  it('refuses members the public visibility change before any query and other package changes after the role check', async () => {
    useRuntime(member);

    await expect(everyCall[9][1]()).rejects.toThrow(adminRequired);
    expect(ran()).toEqual([]);
    await expect(everyCall[10][1]()).rejects.toThrow('maintainer of this package');
    await expect(everyCall[11][1]()).rejects.toThrow('maintainer of this package');
    await expect(everyCall[12][1]()).rejects.toThrow('maintainer of this package');
    await expect(everyCall[13][1]()).rejects.toThrow('maintainer of this package');
    await expect(everyCall[19][1]()).rejects.toThrow('maintainer of this package');
    expect(
      await runSql(
        Sql.readRows(
          schema.distTags,
          fixture.db`SELECT *
FROM "npm_dist_tags"`,
        ),
      ),
    ).toEqual([]);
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

  it('decodes the input before the user check, as the validators did', async () => {
    useRuntime(null);

    await expect(
      runDashboard(users.createUserHandler({ email: 'not-an-email', displayName: '' })),
    ).rejects.toThrow('Invalid email address');
    await expect(runDashboard(registry.getAuditEventsHandler({ limit: 0 }))).rejects.toThrow(
      'Expected a value between 1 and 500',
    );
    await expect(
      runDashboard(packagesFns.purgePackageHandler({ packageName: '', version: '', reason: 'r' })),
    ).rejects.toThrow('Expected a value with a length of at least 1');
    await expect(
      runDashboard(
        registry.updateNpmPassthroughSettingsHandler({
          enabled: true,
          minReleaseAgeSeconds: 0,
          upstreams: [{ ...upstream, url: 'http://insecure.example.com/' }],
        }),
      ),
    ).rejects.toThrow('Upstream registry URL must use https');
    expect(ran()).toEqual([]);
  });

  it('keeps multi-statement writes in one D1 batch', async () => {
    useRuntime(testAdmin);
    const batches: Array<number> = [];
    const originalBatch = fixture.db.config.db.batch.bind(fixture.db.config.db);
    vi.spyOn(fixture.db.config.db, 'batch').mockImplementation((statements) => {
      batches.push(statements.length);
      return originalBatch(statements);
    });

    await runDashboard(
      registry.updateNpmPassthroughSettingsHandler({
        enabled: true,
        minReleaseAgeSeconds: 0,
        upstreams: [upstream, { ...upstream, id: 'mirror' }],
      }),
    );
    // Settings update, upstream delete, upstream insert, audit row.
    expect(batches).toEqual([4]);

    batches.length = 0;
    await runDashboard(
      packagesFns.purgePackageHandler({ packageName: 'solo', version: '1.0.0', reason: 'cleanup' }),
    );
    // Purge writes the audit row, checks the revision, deletes five sets of rows (including hook
    // deliveries), updates the package, and revokes OIDC publish sessions + bumps workload auth
    // versions when no active versions remain. Reindexing checks the new revision before clearing
    // tokens.
    expect(batches).toEqual([10, 2]);

    batches.length = 0;
    await runDashboard(users.deleteUserHandler({ userId: 'member-a' }));
    expect(batches).toEqual([1]);
    expect(
      await runSql(
        Sql.readRows(
          schema.users,
          fixture.db`SELECT *
FROM "users"`,
        ),
      ),
    ).toHaveLength(1);
  });

  it('stores upstream URLs normalized, keeps their user information as before, and refuses duplicate ids', async () => {
    useRuntime(testAdmin);

    await runDashboard(
      registry.updateNpmPassthroughSettingsHandler({
        enabled: true,
        minReleaseAgeSeconds: 0,
        upstreams: [
          {
            ...upstream,
            id: 'Mirror',
            url: 'https://user:pass@npm.example.com/custom?token=1#frag',
          },
        ],
      }),
    );

    const row = await runSql(
      Sql.readFirst(
        schema.npmUpstreamRegistries,
        fixture.db`SELECT *
FROM "npm_upstream_registries"`,
      ),
    );
    expect(row).toMatchObject({ id: 'mirror', url: 'https://user:pass@npm.example.com/custom/' });
    await expect(
      runDashboard(
        registry.updateNpmPassthroughSettingsHandler({
          enabled: true,
          minReleaseAgeSeconds: 0,
          upstreams: [upstream, { ...upstream, id: 'NPMJS' }],
        }),
      ),
    ).rejects.toThrow('Upstream ids must be unique');
  });
});

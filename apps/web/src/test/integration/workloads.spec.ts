import type { TestWebRuntime } from '@/test/runtime.ts';
import type { RegistryManagementFixture } from '@/test/test-utils.ts';

import { runDashboard } from '@/server/runtime/bridge.server.ts';
import { makeTestRuntime, runWithLayer, testAdmin, testLayer } from '@/test/runtime.ts';
import { createRegistryManagementFixture, seedRegistryUser } from '@/test/test-utils.ts';
import * as schema from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { Layer, Logger, References } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const wire = vi.hoisted(() => ({ runtime: undefined as unknown }));

vi.mock('@/server/runtime/layer.server.ts', () => ({
  webRuntime: () => wire.runtime,
}));

const grants = await import('@/features/access/workload/operations.server.ts');
const workloadFns = await import('@/features/workloads/operations.server.ts');
const { createWorkloadHandler } = await import('@/features/workloads/operations.server.ts');

const adminRequired = 'This action requires an administrator. Ask an admin to change your role.';
const vercelClaims = {
  owner_id: 'team_abc123',
  project_id: 'prj_def456',
  environments: ['production'],
};
const member = {
  id: 'member-a',
  email: 'alice@example.com',
  displayName: null,
  role: 'member' as const,
};

const readCalls = [
  ['listWorkloads', () => runDashboard(workloadFns.listWorkloadsHandler())],
  ['getWorkload', () => runDashboard(workloadFns.getWorkloadHandler({ workloadId: 'wl_1' }))],
  [
    'getWorkloadSessions',
    () => runDashboard(workloadFns.getWorkloadSessionsHandler({ workloadId: 'wl_1' })),
  ],
  [
    'getPackageWorkloadGrants',
    () => runDashboard(grants.getPackageWorkloadGrantsHandler({ packageName: 'solo' })),
  ],
  [
    'getOrganizationWorkloadGrants',
    () => runDashboard(grants.getOrganizationWorkloadGrantsHandler({ organizationId: 'o' })),
  ],
  [
    'getWorkloadGrants',
    () => runDashboard(grants.getWorkloadGrantsHandler({ workloadId: 'wl_1' })),
  ],
  [
    'getWorkloadGrantCandidates',
    () => runDashboard(grants.getWorkloadGrantCandidatesHandler({ packageName: 'solo' })),
  ],
  [
    'getWorkloadGrantTargets',
    () => runDashboard(grants.getWorkloadGrantTargetsHandler({ query: 'a' })),
  ],
] as const;

const writeCalls = [
  [
    'createWorkloadGrant',
    () =>
      runDashboard(
        grants.createWorkloadGrantHandler({
          workloadId: 'wl_1',
          packageName: 'solo',
          permission: 'read',
        }),
      ),
  ],
  [
    'updateWorkloadGrant',
    () => runDashboard(grants.updateWorkloadGrantHandler({ grantId: 'wg_1', permission: 'read' })),
  ],
  [
    'deleteWorkloadGrant',
    () => runDashboard(grants.deleteWorkloadGrantHandler({ grantId: 'wg_1' })),
  ],
] as const;

const adminCalls = [
  [
    'createWorkload',
    () =>
      runDashboard(
        workloadFns.createWorkloadHandler({
          provider: 'vercel',
          name: 'Web',
          claims: vercelClaims,
        }),
      ),
  ],
  [
    'updateWorkload',
    () => runDashboard(workloadFns.updateWorkloadHandler({ workloadId: 'wl_1', name: 'x' })),
  ],
  [
    'setWorkloadEnabled',
    () =>
      runDashboard(workloadFns.setWorkloadEnabledHandler({ workloadId: 'wl_1', enabled: false })),
  ],
  [
    'revokeWorkloadSessions',
    () => runDashboard(workloadFns.revokeWorkloadSessionsHandler({ workloadId: 'wl_1' })),
  ],
  ['deleteWorkload', () => runDashboard(workloadFns.deleteWorkloadHandler({ workloadId: 'wl_1' }))],
] as const;

describe('workload operations are wired to their handlers', () => {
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
    seededStatements = fixture.sqlStatements.length;
  });

  afterEach(async () => {
    await runtime?.dispose();
    runtime = undefined;
    fixture.close();
  });

  it.each([...readCalls, ...writeCalls, ...adminCalls])(
    '%s redirects anonymous requests before any query',
    async (_name, call) => {
      useRuntime(null);

      await expect(call()).rejects.toMatchObject({ options: { to: '/login' } });
      expect(fixture.sqlStatements.slice(seededStatements)).toEqual([]);
    },
  );

  it.each(adminCalls)(
    '%s refuses members with the administrator message before any query',
    async (_name, call) => {
      useRuntime(member);

      await expect(call()).rejects.toThrow(adminRequired);
      expect(fixture.sqlStatements.slice(seededStatements)).toEqual([]);
    },
  );

  it('decodes the input before checking the user, as the validators did', async () => {
    useRuntime(null);

    await expect(
      runDashboard(
        workloadFns.createWorkloadHandler({
          provider: 'vercel',
          name: '   ',
          claims: vercelClaims,
        }),
      ),
    ).rejects.toThrow('Name is required.');
    await expect(
      runDashboard(workloadFns.getWorkloadHandler({ workloadId: '  ' })),
    ).rejects.toThrow('Expected a value with a length of at least 1');
    await expect(runDashboard(grants.getWorkloadGrantCandidatesHandler({}))).rejects.toThrow(
      'Choose either a package or an organization.',
    );
    expect(fixture.sqlStatements.slice(seededStatements)).toEqual([]);
  });

  it('lets members read and ask for their own targets but not create workloads', async () => {
    useRuntime(member);

    await expect(runDashboard(workloadFns.listWorkloadsHandler())).resolves.toEqual([]);
    await expect(runDashboard(grants.getWorkloadGrantTargetsHandler(undefined))).resolves.toEqual(
      [],
    );
    await expect(
      runDashboard(workloadFns.getWorkloadHandler({ workloadId: 'wl_missing' })),
    ).resolves.toBeNull();
    await expect(
      runDashboard(
        workloadFns.createWorkloadHandler({
          provider: 'vercel',
          name: 'Web',
          claims: vercelClaims,
        }),
      ),
    ).rejects.toThrow(adminRequired);
  });

  it('creates and lists a workload for an administrator', async () => {
    useRuntime(testAdmin);

    const { id } = await runDashboard(
      workloadFns.createWorkloadHandler({ provider: 'vercel', name: 'Web', claims: vercelClaims }),
    );
    expect(id).toMatch(/^wl_/u);
    await expect(runDashboard(workloadFns.listWorkloadsHandler())).resolves.toMatchObject([
      { id, name: 'Web', provider: 'vercel' },
    ]);
    await expect(
      runDashboard(
        workloadFns.createWorkloadHandler({
          provider: 'vercel',
          name: 'Again',
          claims: vercelClaims,
        }),
      ),
    ).rejects.toThrow(`A workload with this identity already exists: Web [${id}|enabled]`);
  });
});

describe('workload failure logging', () => {
  let fixture: RegistryManagementFixture;

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    await seedRegistryUser(fixture.db, testAdmin);
  });

  afterEach(() => {
    fixture.close();
  });

  it('logs a failed write under its event with the generic text, never the provider token', async () => {
    const entries: Array<{ message: unknown; annotations: unknown; failed: boolean }> = [];
    const logger = Logger.make<unknown, void>(({ message, fiber, cause }) => {
      entries.push({
        message,
        annotations: { ...fiber.getRef(References.CurrentLogAnnotations) },
        failed: cause.reasons.length > 0,
      });
    });
    // Break the audit table so the create batch fails after every check passed.
    fixture.sqliteDb.exec('drop table audit_logs');

    await expect(
      runWithLayer(
        createWorkloadHandler({ provider: 'vercel', name: 'Web', claims: vercelClaims }),
        Layer.mergeAll(
          testLayer({
            db: fixture.db,
            env: { TRUSTED_PUBLISHING_GITHUB_TOKEN: 'gh-secret-token' },
          }),
          Logger.layer([logger]),
        ),
      ),
    ).rejects.toThrow('Could not create the workload. Try again in a moment.');

    expect(entries).toEqual([
      {
        message: ['Could not create the workload. Try again in a moment.'],
        annotations: { event: 'workload.create_failed' },
        failed: true,
      },
    ]);
    expect(JSON.stringify(entries)).not.toContain('gh-secret-token');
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
});

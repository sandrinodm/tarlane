import type { TestWebRuntime } from '@/test/runtime.ts';
import type { RegistryManagementFixture } from '@/test/test-utils.ts';

import { runDashboard } from '@/server/runtime/bridge.server.ts';
import { makeTestRuntime, testAdmin } from '@/test/runtime.ts';
import {
  createRegistryManagementFixture,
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

const { createPublishGrantHandler, getMyPublishGrantsHandler, getUserPublishGrantsHandler } =
  await import('@/features/access/publish/operations.server.ts');
const { createOrganizationHandler, getOrganizationManagementHandler } =
  await import('@/features/organizations/operations.server.ts');

describe('npm grant and organization operations are wired to their handlers', () => {
  let fixture: RegistryManagementFixture;
  let runtime: TestWebRuntime | undefined;
  const member = {
    id: 'member-a',
    email: 'alice@example.com',
    displayName: null,
    role: 'member' as const,
  };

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
    await seedRegistryUser(fixture.db, {
      id: 'member-b',
      email: 'bob@example.com',
      role: 'member',
    });
    await seedRegistryPackage(fixture.db, { packageName: 'solo', scope: null });
  });

  afterEach(async () => {
    await runtime?.dispose();
    runtime = undefined;
    fixture.close();
  });

  it('creates a publish grant for an administrator and validates the input first', async () => {
    useRuntime(testAdmin);

    await expect(runDashboard(createPublishGrantHandler({ userId: 'member-a' }))).rejects.toThrow(
      'Choose either',
    );
    await expect(
      runDashboard(createPublishGrantHandler({ userId: 'ghost', packageName: 'solo' })),
    ).rejects.toThrow('User was not found.');
    await expect(
      runDashboard(createPublishGrantHandler({ userId: 'member-a', packageName: 'solo' })),
    ).resolves.toMatchObject({
      created: true,
    });
    expect(
      await runSql(
        Sql.readRows(
          schema.publishGrants,
          fixture.db`SELECT *
FROM "npm_publish_grants"`,
        ),
      ),
    ).toHaveLength(1);
  });

  it('applies the signed-in and admin-or-self checks of the grant reads', async () => {
    useRuntime(null);
    await expect(runDashboard(getMyPublishGrantsHandler())).rejects.toMatchObject({
      options: { to: '/login' },
    });
    await expect(
      runDashboard(getUserPublishGrantsHandler({ userId: 'member-a' })),
    ).rejects.toMatchObject({
      options: { to: '/login' },
    });

    useRuntime(member);
    await expect(runDashboard(getMyPublishGrantsHandler())).resolves.toEqual({
      packages: [],
      organizations: [],
      coveredPackages: [],
    });
    await expect(
      runDashboard(getUserPublishGrantsHandler({ userId: 'member-a' })),
    ).resolves.toEqual([]);
    await expect(runDashboard(getUserPublishGrantsHandler({ userId: 'member-b' }))).rejects.toThrow(
      'This action requires an administrator. Ask an admin to change your role.',
    );
  });

  it('guards organization changes with the administrator check and reads with the user check', async () => {
    useRuntime(member);
    await expect(
      runDashboard(createOrganizationHandler({ slug: 'ops', displayName: '', description: '' })),
    ).rejects.toThrow('This action requires an administrator. Ask an admin to change your role.');
    await expect(runDashboard(getOrganizationManagementHandler())).resolves.toMatchObject({
      metrics: { organizationCount: 0 },
    });

    useRuntime(testAdmin);
    await expect(
      runDashboard(createOrganizationHandler({ slug: '.bad', displayName: '', description: '' })),
    ).rejects.toThrow('invalid npm organization slug');
    const created = await runDashboard(
      createOrganizationHandler({ slug: 'Ops', displayName: '', description: '' }),
    );
    expect(created.id).toMatch(/^org_/u);
    await expect(
      runDashboard(createOrganizationHandler({ slug: 'ops', displayName: '', description: '' })),
    ).rejects.toThrow('organization slug already exists');
  });
});

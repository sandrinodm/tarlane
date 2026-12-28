import type { RegistryManagementFixture } from '@/test/test-utils.ts';

import { runTest } from '@/test/runtime.ts';
import {
  createRegistryManagementFixture,
  seedRegistryPackage,
  seedRegistryUser,
  seedRows,
} from '@/test/test-utils.ts';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { getMyPublishGrantsHandler } from './publish/operations.server.ts';
import { getWorkloadGrantTargetsHandler } from './workload/operations.server.ts';

const owner = {
  id: 'member-a',
  email: 'member@example.com',
  displayName: null,
  role: 'member' as const,
};

describe('access offered through an organization', () => {
  let fixture: RegistryManagementFixture;
  const load = async () => {
    const context = { db: fixture.db, user: owner };
    return JSON.stringify([
      await runTest(getMyPublishGrantsHandler(), context),
      await runTest(getWorkloadGrantTargetsHandler({ query: 'acme' }), context),
    ]);
  };

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    await seedRegistryUser(fixture.db, owner);
    await seedRows(fixture.db, 'npm_organizations', [
      { id: 'org-acme', slug: 'acme', scope: '@acme', displayName: 'Acme', status: 'active' },
    ]);
    await seedRegistryPackage(fixture.db);
    await seedRows(fixture.db, 'npm_publish_grants', [
      { id: 'grant-a', userId: owner.id, organizationId: 'org-acme', role: 'owner' },
    ]);
  });

  afterEach(() => fixture.close());

  it.each([
    ['an administrator', { ...owner, id: 'operator-a', role: 'admin' as const }],
    ['an owner of the package itself', { ...owner, id: 'member-b' }],
  ])('does not offer a package of an archived organization to %s', async (_viewer, user) => {
    await seedRegistryUser(fixture.db, { ...user, email: 'other@example.com' });
    await seedRows(fixture.db, 'npm_publish_grants', [
      { id: 'grant-b', userId: user.id, packageName: '@acme/widget', role: 'owner' },
    ]);
    const targets = async () =>
      JSON.stringify(
        await runTest(getWorkloadGrantTargetsHandler({ query: 'acme' }), { db: fixture.db, user }),
      );
    expect(await targets()).toContain('@acme/widget');

    fixture.sqliteDb.exec("UPDATE npm_organizations SET status = 'archived'");
    expect(await targets()).not.toContain('@acme/widget');
  });

  it('covers an active organization and nothing of an archived one', async () => {
    expect(await load()).toContain('@acme');

    fixture.sqliteDb.exec("UPDATE npm_organizations SET status = 'archived'");
    expect(await load()).not.toContain('@acme');
  });
});

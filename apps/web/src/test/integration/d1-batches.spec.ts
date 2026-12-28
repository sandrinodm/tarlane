import type { RegistryManagementFixture, RegistryManagementTestDb } from '@/test/test-utils.ts';

import {
  createPublishGrantHandler,
  deletePublishGrantHandler,
  updatePublishGrantRoleHandler,
} from '@/features/access/publish/operations.server.ts';
import {
  purgePackageHandler,
  yankPackageVersionHandler,
} from '@/features/packages/operations.server.ts';
import { updateNpmPassthroughSettingsHandler } from '@/features/registry/operations.server.ts';
import { deleteUserHandler } from '@/features/users/operations.server.ts';
import { runTest } from '@/test/runtime.ts';
import {
  createRegistryManagementFixture,
  seedPackageVersion,
  seedRegistryPackage,
  seedRegistryUser,
} from '@/test/test-utils.ts';
import { runSql } from '@tarlane/db/test/client';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

const admin = {
  id: 'operator-a',
  email: 'admin@example.com',
  displayName: null,
  role: 'admin' as const,
};

/**
 * Exercise the real Effect D1 driver against a transactional SQLite binding with migrations.
 */
describe('dashboard batches on the D1 driver', () => {
  let fixture: RegistryManagementFixture;
  let seedDb: RegistryManagementTestDb;

  const run = <A>(effect: Parameters<typeof runTest<A>>[0]) =>
    runTest(effect, { db: fixture.db, user: { ...admin } });
  const count = (table: string) => {
    const row = fixture.sqliteDb.prepare(`SELECT count(*) AS n FROM ${table}`).get();
    return typeof row?.n === 'number' ? row.n : -1;
  };

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    seedDb = fixture.db;
    await seedRegistryUser(seedDb, admin);
    await seedRegistryUser(seedDb, { id: 'member-a', email: 'alice@example.com', role: 'member' });
    await seedRegistryPackage(seedDb);
  });

  afterEach(() => {
    fixture.close();
  });

  it('binds parameterized SQL in an atomic batch', async () => {
    const client = fixture.db;
    const [, remaining] = await runSql(
      client.batch([
        client`DELETE FROM users WHERE id = ${'member-a'}`,
        client`SELECT id FROM users WHERE id = ${'member-a'}`,
      ]),
    );
    expect(remaining).toEqual([]);
  });

  it('saves upstream settings over several insert statements and the audit row', async () => {
    const upstreams = Array.from({ length: 11 }, (_, index) => ({
      id: `mirror-${index}`,
      name: `Mirror ${index}`,
      url:
        index === 0
          ? 'https://build:secret@mirror-0.example.com/'
          : `https://mirror-${index}.example.com/`,
      enabled: true,
      sortOrder: index,
      requestTimeoutMs: 5000,
      onError: 'stop' as const,
    }));
    await run(
      updateNpmPassthroughSettingsHandler({ enabled: true, minReleaseAgeSeconds: 0, upstreams }),
    );

    expect(count('npm_upstream_registries')).toBe(11);
    expect(count('audit_logs')).toBe(1);
  });

  it('yanks the latest version, re-points latest and records the yank in one batch', async () => {
    await seedPackageVersion(seedDb, '1.0.0');
    await seedPackageVersion(seedDb, '2.0.0');
    await runSql(
      seedDb`INSERT INTO "npm_dist_tags" ${seedDb.insert({ packageName: '@acme/widget', tag: 'latest', version: '2.0.0' })}`,
    );

    await run(
      yankPackageVersionHandler({ packageName: '@acme/widget', version: '2.0.0', reason: 'bad' }),
    );

    expect(
      fixture.sqliteDb.prepare("SELECT version FROM npm_dist_tags WHERE tag = 'latest'").get(),
    ).toEqual({
      version: '1.0.0',
    });
    expect(fixture.sqliteDb.prepare('SELECT latest_version FROM npm_packages').get()).toEqual({
      latest_version: '1.0.0',
    });
    expect(
      fixture.sqliteDb
        .prepare("SELECT status FROM npm_package_versions WHERE version = '2.0.0'")
        .get(),
    ).toEqual({
      status: 'yanked',
    });
    expect(count('audit_logs')).toBe(1);
  });

  it('purges a whole package with its grants in one batch', async () => {
    await seedPackageVersion(seedDb, '1.0.0');
    await run(
      createPublishGrantHandler({
        userId: 'member-a',
        packageName: '@acme/widget',
        role: 'maintainer',
      }),
    );

    await run(purgePackageHandler({ packageName: '@acme/widget', version: '', reason: 'cleanup' }));

    expect(count('npm_packages')).toBe(0);
    expect(count('npm_publish_grants')).toBe(0);
  });

  it('creates, changes and deletes a publish grant', async () => {
    const created = await run(
      createPublishGrantHandler({
        userId: 'member-a',
        packageName: '@acme/widget',
        role: 'maintainer',
      }),
    );
    await run(updatePublishGrantRoleHandler({ grantId: created.id, role: 'owner' }));
    await run(deletePublishGrantHandler({ grantId: created.id }));

    expect(count('npm_publish_grants')).toBe(0);
    expect(count('audit_logs')).toBe(3);
  });

  it('deletes a user with the conditional grant audit rows', async () => {
    await run(
      createPublishGrantHandler({
        userId: 'member-a',
        packageName: '@acme/widget',
        role: 'maintainer',
      }),
    );

    await run(deleteUserHandler({ userId: 'member-a' }));

    expect(
      fixture.sqliteDb.prepare("SELECT id FROM users WHERE id = 'member-a'").get(),
    ).toBeUndefined();
    expect(
      fixture.sqliteDb
        .prepare(
          "SELECT count(*) AS n FROM audit_logs WHERE event_type = 'npm.publish_grant.delete'",
        )
        .get(),
    ).toEqual({ n: 1 });
  });
});

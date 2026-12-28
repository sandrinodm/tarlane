import type { RegistryManagementFixture } from '@/test/test-utils.ts';

import { runTest, testAdmin } from '@/test/runtime.ts';
import {
  createRegistryManagementFixture,
  seedPackageVersion,
  seedRegistryPackage,
  seedRegistryUser,
  seedRows,
} from '@/test/test-utils.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { deprecatePackageVersionHandler, purgePackageHandler } from './operations.server.ts';

const packageName = '@acme/widget';

describe('package writes that fail part of the way', () => {
  let fixture: RegistryManagementFixture;
  const deleteObject = vi.fn<(key: string | Array<string>) => Promise<void>>(async () => undefined);
  const run = <A>(effect: Parameters<typeof runTest<A>>[0]) =>
    runTest(effect, { db: fixture.db, user: testAdmin, bucket: { delete: deleteObject } });
  const rows = (query: string) => fixture.sqliteDb.prepare(query).all();
  const deprecate = (message: string) =>
    run(deprecatePackageVersionHandler({ packageName, version: '1.0.0', message }));

  beforeEach(async () => {
    vi.clearAllMocks();
    fixture = createRegistryManagementFixture();
    await seedRegistryUser(fixture.db, testAdmin);
    await seedRegistryPackage(fixture.db);
    await seedPackageVersion(fixture.db, '1.0.0');
  });

  afterEach(() => fixture.close());

  it('deletes the stored files of a purged version when the search index cannot be rebuilt', async () => {
    await seedPackageVersion(fixture.db, '2.0.0');
    await seedRows(fixture.db, 'npm_attachments', [
      {
        id: 'att_1',
        packageName,
        version: '1.0.0',
        kind: 'tarball',
        attachmentName: 'widget-1.0.0.tgz',
        contentType: 'application/octet-stream',
        r2Key: 'packages/widget-1.0.0.tgz',
        length: 1,
        sha1: '0123456789abcdef0123456789abcdef01234567',
        sha512Integrity: 'sha512-test',
      },
    ]);
    fixture.sqliteDb.exec(
      "CREATE TRIGGER fail_index BEFORE INSERT ON npm_search_tokens BEGIN SELECT RAISE(ABORT, 'index'); END",
    );

    await expect(
      run(purgePackageHandler({ packageName, version: '1.0.0', reason: 'leak' })),
    ).resolves.toMatchObject({ ok: true, r2Deleted: ['packages/widget-1.0.0.tgz'] });
    expect(deleteObject).toHaveBeenCalledWith('packages/widget-1.0.0.tgz');
    expect(rows('SELECT version FROM npm_package_versions')).toEqual([{ version: '2.0.0' }]);
  });

  it('leaves the version unchanged when the package update of a deprecation fails', async () => {
    const before = rows('SELECT metadata_rev FROM npm_packages');
    fixture.sqliteDb.exec(
      "CREATE TRIGGER fail_package BEFORE UPDATE ON npm_packages BEGIN SELECT RAISE(ABORT, 'package'); END",
    );
    await expect(deprecate('use 2.x')).rejects.toThrow('Reference: unavailable');

    expect(rows('SELECT deprecated FROM npm_package_versions')).toEqual([{ deprecated: null }]);
    expect(rows('SELECT metadata_rev FROM npm_packages')).toEqual(before);
    expect(rows('SELECT id FROM audit_logs')).toEqual([]);
  });

  it('refuses a deprecation when the package changes before the write', async () => {
    const original = fixture.db.batch.bind(fixture.db);
    vi.spyOn(fixture.db, 'batch').mockImplementationOnce((statements) => {
      fixture.sqliteDb.exec("UPDATE npm_packages SET metadata_rev = '9-other'");
      return original(statements);
    });
    await expect(deprecate('use 2.x')).rejects.toThrow(
      'The package changed. Refresh and try again.',
    );

    expect(rows('SELECT deprecated FROM npm_package_versions')).toEqual([{ deprecated: null }]);
    expect(rows('SELECT id FROM audit_logs')).toEqual([]);
  });

  it('records a hook event for deprecating and for restoring a version', async () => {
    await deprecate('use 2.x');
    await deprecate('');

    expect(
      rows(
        'SELECT change_event AS event, change_json AS json FROM npm_package_changes ORDER BY seq',
      )
        .slice(-2)
        .map((row) => row.event),
    ).toEqual(['package:deprecated', 'package:undeprecated']);
    expect(rows('SELECT deprecated FROM npm_package_versions')).toEqual([{ deprecated: null }]);
  });
});

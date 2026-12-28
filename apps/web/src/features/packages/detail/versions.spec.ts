import type { RegistryManagementFixture } from '@/test/test-utils.ts';

import {
  layerTestObjectStorage,
  makeTestR2ObjectBody,
  runTest,
  testAdmin,
} from '@/test/runtime.ts';
import {
  createRegistryManagementFixture,
  seedPackageVersion,
  seedRegistryPackage,
  seedRegistryUser,
  seedRows,
} from '@/test/test-utils.ts';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { getPackageDetailHandler } from './operations.server.ts';

const packageName = '@acme/widget';

describe('package versions by tab', () => {
  let fixture: RegistryManagementFixture;
  let readmeReads = 0;
  const load = async (input: {
    tab: string;
    versionsBefore?: unknown;
    includeVersion?: string;
  }) => {
    const detail = await runTest(getPackageDetailHandler({ packageName, ...input }), {
      db: fixture.db,
      user: testAdmin,
      storage: layerTestObjectStorage({
        get: (key) =>
          Effect.sync(() => {
            readmeReads += 1;
            return makeTestR2ObjectBody(key, '# Widget', 'text/markdown');
          }),
      }),
    });
    if (detail === null) {
      throw new Error('The package was not found');
    }

    return { ...detail, listed: detail.operation.versions.map((row) => row.version) };
  };

  beforeEach(async () => {
    readmeReads = 0;
    fixture = createRegistryManagementFixture();
    await seedRegistryUser(fixture.db, testAdmin);
    await seedRegistryPackage(fixture.db);
    // Every pair of versions shares a publish time, so pages also have to split within one second.
    await seedRows(
      fixture.db,
      'npm_package_versions',
      Array.from({ length: 205 }, (_, index) => ({
        packageName,
        version: `1.0.${index}`,
        status: index === 3 ? 'yanked' : 'active',
        manifestJson: JSON.stringify({ name: packageName, version: `1.0.${index}` }),
        abbreviatedManifestJson: JSON.stringify({ name: packageName, version: `1.0.${index}` }),
        keywordsJson: '[]',
        readmeR2Key: `readme/${index}`,
        createdAt: 1000 + Math.floor(index / 2),
      })),
    );
    fixture.sqliteDb.exec(
      "INSERT INTO npm_dist_tags (package_name, tag, version) VALUES ('@acme/widget', 'latest', '1.0.0'); UPDATE npm_packages SET latest_version = '1.0.0'",
    );
  });

  afterEach(() => fixture.close());

  it('lists every version exactly once across pages, newest first', async () => {
    const first = await load({ tab: 'versions' });
    const second = await load({ tab: 'versions', versionsBefore: first.olderVersions });
    const third = await load({ tab: 'versions', versionsBefore: second.olderVersions });
    expect([first, second, third].map((page) => page.listed.length)).toEqual([100, 100, 5]);
    expect(first.listed[0]).toBe('1.0.204');
    expect(new Set([...first.listed, ...second.listed, ...third.listed]).size).toBe(205);
    expect(third.olderVersions).toBeNull();
  });

  it('adds the latest or requested version to the files tab when it is on an older page', async () => {
    expect((await load({ tab: 'files' })).listed.at(-1)).toBe('1.0.0');
    expect((await load({ tab: 'files', includeVersion: '1.0.7' })).listed.at(-1)).toBe('1.0.7');
    expect((await load({ tab: 'files', includeVersion: '1.0.3' })).listed).not.toContain('1.0.3');
  });

  it('offers only active versions as tag targets', async () => {
    await seedPackageVersion(fixture.db, '9.0.0', { status: 'yanked' });
    fixture.sqliteDb.exec(
      "UPDATE npm_package_versions SET created_at = 9999 WHERE version = '9.0.0'",
    );

    expect((await load({ tab: 'versions' })).listed[0]).toBe('9.0.0');
    expect((await load({ tab: 'tags' })).listed[0]).toBe('1.0.204');
  });

  it('reads the README for the package tab only', async () => {
    await load({ tab: 'versions' });
    await load({ tab: 'access' });
    expect(readmeReads).toBe(0);

    const overview = await load({ tab: 'package' });
    expect(readmeReads).toBe(1);
    expect(overview.latest?.readme.content).toBe('# Widget');
    expect(overview.listed).toEqual([]);
  });
});

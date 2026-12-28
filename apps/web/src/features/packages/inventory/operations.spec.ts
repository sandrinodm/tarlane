import type { RegistryManagementFixture } from '@/test/test-utils.ts';
import type * as schema from '@tarlane/db';
import type { Insert } from '@tarlane/db';

import { runTest, testAdmin } from '@/test/runtime.ts';
import { createRegistryManagementFixture } from '@/test/test-utils.ts';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { listPackagesHandler } from './operations.server.ts';

describe('listPackages', () => {
  let fixture: RegistryManagementFixture;
  const listPackages = (
    input: { data?: unknown } = {},
    user: typeof testAdmin | null = testAdmin,
  ) => runTest(listPackagesHandler(input.data), { db: fixture.db, user });

  beforeEach(() => {
    fixture = createRegistryManagementFixture();
  });

  afterEach(() => {
    fixture.close();
  });

  it('lists packages ordered by updated timestamp descending with a stable shape', async () => {
    await runSql(
      fixture.db`INSERT INTO "npm_organizations" ${fixture.db.insert({
        id: 'org_acme',
        slug: 'acme',
        scope: '@acme',
        displayName: 'Acme',
        status: 'active',
        createdAt: 50,
        updatedAt: 50,
      })}`,
    );
    await runSql(
      fixture.db.batch(
        [
          {
            name: '@acme/old',
            normalizedName: '@acme/old',
            scope: '@acme',
            organizationId: 'org_acme',
            visibility: 'private',
            description: 'Old package',
            updatedAt: 100,
          },
          {
            name: 'new-package',
            normalizedName: 'new-package',
            scope: null,
            visibility: 'public',
            description: null,
            latestVersion: null,
            updatedAt: 200,
          },
        ].map((record) => fixture.db`INSERT INTO "npm_packages" ${fixture.db.insert(record)}`),
      ),
    );
    await runSql(
      fixture.db`INSERT INTO "npm_package_versions" ${fixture.db.insert(createVersion('@acme/old', '1.0.0'))}`,
    );
    await runSql(
      fixture.db`INSERT INTO "npm_dist_tags" ${fixture.db.insert({
        packageName: '@acme/old',
        tag: 'latest',
        version: '1.0.0',
        createdAt: 100,
        updatedAt: 100,
      })}`,
    );

    const result = await listPackages({ data: { limit: 10 } });
    expect(result).toEqual({
      hasMore: false,
      metrics: {
        packageCount: 2,
        storageBytes: 0,
        versionCount: 1,
      },
      packages: [
        {
          name: 'new-package',
          scope: null,
          visibility: 'public',
          description: null,
          latestVersion: null,
          organization: null,
          updatedAt: 200,
        },
        {
          name: '@acme/old',
          scope: '@acme',
          visibility: 'private',
          description: 'Old package',
          latestVersion: '1.0.0',
          organization: {
            id: 'org_acme',
            slug: 'acme',
            scope: '@acme',
            displayName: 'Acme',
            status: 'active',
          },
          updatedAt: 100,
        },
      ],
    });
  });

  it('searches names literally and breaks cursor ties by package name', async () => {
    await runSql(
      fixture.db`INSERT INTO "npm_packages" ${fixture.db.insert(
        Sql.nonEmpty(
          ['scope_a', 'scope_b', 'scope-c'].map((name) => ({
            name,
            normalizedName: name,
            updatedAt: 100,
          })),
        ),
      )}`,
    );
    const first = await listPackages({ data: { search: 'SCOPE_', limit: 1 } });
    expect(first.hasMore).toBe(true);
    expect(first.packages.map((row) => row.name)).toEqual(['scope_b']);
    const next = await listPackages({
      data: { search: 'scope_', limit: 1, after: 'scope_b', updatedAt: 100 },
    });
    expect(next.hasMore).toBe(false);
    expect(next.packages.map((row) => row.name)).toEqual(['scope_a']);
    expect(next.metrics.packageCount).toBe(3);
  });

  it('limits the visible package page', async () => {
    await runSql(
      fixture.db.batch(
        [
          {
            name: 'first-package',
            normalizedName: 'first-package',
            updatedAt: 100,
          },
          {
            name: 'second-package',
            normalizedName: 'second-package',
            updatedAt: 200,
          },
        ].map((record) => fixture.db`INSERT INTO "npm_packages" ${fixture.db.insert(record)}`),
      ),
    );

    const result = await listPackages({ data: { limit: 1 } });
    expect(result.packages).toHaveLength(1);
    expect(result.packages[0]?.name).toBe('second-package');
  });

  it('returns registry-wide version and storage metrics outside the visible page limit', async () => {
    await runSql(
      fixture.db.batch(
        [
          {
            name: 'first-package',
            normalizedName: 'first-package',
            updatedAt: 100,
          },
          {
            name: 'second-package',
            normalizedName: 'second-package',
            updatedAt: 200,
          },
        ].map((record) => fixture.db`INSERT INTO "npm_packages" ${fixture.db.insert(record)}`),
      ),
    );
    await runSql(
      fixture.db.batch(
        [
          createVersion('first-package', '1.0.0'),
          createVersion('first-package', '1.1.0'),
          createVersion('second-package', '2.0.0'),
        ].map(
          (record) => fixture.db`INSERT INTO "npm_package_versions" ${fixture.db.insert(record)}`,
        ),
      ),
    );
    await runSql(
      fixture.db.batch(
        [
          createAttachment('att-a', 'first-package', '1.0.0', 512),
          createAttachment('att-b', 'first-package', '1.1.0', 1024),
          createAttachment('att-c', 'second-package', '2.0.0', 2048),
        ].map((record) => fixture.db`INSERT INTO "npm_attachments" ${fixture.db.insert(record)}`),
      ),
    );

    const result = await listPackages({ data: { limit: 1 } });
    expect(result.metrics).toEqual({
      packageCount: 2,
      storageBytes: 3584,
      versionCount: 3,
    });
    expect(result.packages).toHaveLength(1);
  });

  it('applies the default limit when no input is given', async () => {
    await runSql(
      fixture.db`INSERT INTO "npm_packages" ${fixture.db.insert({ name: 'only', normalizedName: 'only', updatedAt: 1 })}`,
    );

    const result = await listPackages();
    expect(result.packages).toHaveLength(1);
  });

  it('rejects an out-of-range limit', async () => {
    await expect(listPackages({ data: { limit: 0 } })).rejects.toThrow('limit');
    await expect(listPackages({ data: { limit: 101 } })).rejects.toThrow('limit');
  });

  it('redirects anonymous requests before reading data or setting headers', async () => {
    await expect(listPackages({ data: { limit: 10 } }, null)).rejects.toMatchObject({
      options: { to: '/login' },
    });
    expect(fixture.sqlStatements).toEqual([]);
  });
});

function createVersion(
  packageName: string,
  version: string,
): Insert<typeof schema.packageVersions> {
  return {
    packageName,
    version,
    status: 'active',
    manifestJson: JSON.stringify({ name: packageName, version }),
    abbreviatedManifestJson: JSON.stringify({ name: packageName, version }),
    createdAt: 100,
  };
}

function createAttachment(
  id: string,
  packageName: string,
  version: string,
  length: number,
): Insert<typeof schema.attachments> {
  return {
    id,
    packageName,
    version,
    kind: 'tarball',
    attachmentName: `${packageName}-${version}.tgz`,
    r2Key: `packages/${id}.tgz`,
    length,
    sha1: `sha1-${id}`,
    sha512Integrity: `sha512-${id}`,
    createdAt: 100,
  };
}

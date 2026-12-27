import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import {
  applySchemaMigrations,
  db,
  seedPackage,
  seedPackageVersion,
  uniqueName,
} from '../../../test/test-utils.ts';
import { distTags } from './index.ts';

describe('dist tags schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the dist_tags table', () => {
    expect(distTags.tableName).toBe('npm_dist_tags');
  });

  it('stores dist-tags with timestamp defaults', async () => {
    const version = await seedPackageVersion({ status: 'active' });
    await runSql(
      db()`INSERT INTO "npm_dist_tags" ${db().insert({ packageName: version.packageName, tag: 'latest', version: version.version })}`,
    );

    const row = await runSql(
      Sql.first(
        {
          createdAt: distTags.fields.createdAt,
          updatedAt: distTags.fields.updatedAt,
        },
        db()`SELECT "npm_dist_tags"."created_at" AS "createdAt", "npm_dist_tags"."updated_at" AS "updatedAt"
FROM "npm_dist_tags"
WHERE (("npm_dist_tags"."package_name" = ${version.packageName}) AND ("npm_dist_tags"."tag" = ${'latest'}))`,
      ),
    );
    expect(row).toMatchObject({
      createdAt: expect.any(Number),
      updatedAt: expect.any(Number),
    });
  });

  it('enforces one tag value per package', async () => {
    const version = await seedPackageVersion({ status: 'active' });
    await runSql(
      db()`INSERT INTO "npm_dist_tags" ${db().insert({ packageName: version.packageName, tag: 'latest', version: version.version })}`,
    );

    await expect(
      runSql(
        db()`INSERT INTO "npm_dist_tags" ${db().insert({ packageName: version.packageName, tag: 'latest', version: version.version })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('requires a target version from the same package', async () => {
    const firstVersion = await seedPackageVersion({ status: 'active' });
    const secondVersion = await seedPackageVersion({ status: 'active' });

    await expect(
      runSql(
        db()`INSERT INTO "npm_dist_tags" ${db().insert({
          packageName: firstVersion.packageName,
          tag: 'latest',
          version: uniqueName('missing-version'),
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "npm_dist_tags" ${db().insert({
          packageName: firstVersion.packageName,
          tag: 'latest',
          version: secondVersion.version,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('requires tags to target active versions and prevents tagged versions from becoming inactive', async () => {
    const activeVersion = await seedPackageVersion({ status: 'active' });
    const publishingVersion = await seedPackageVersion();
    await expect(
      runSql(
        db()`INSERT INTO "npm_dist_tags" ${db().insert({
          packageName: publishingVersion.packageName,
          tag: 'next',
          version: publishingVersion.version,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await runSql(
      db()`INSERT INTO "npm_dist_tags" ${db().insert({
        packageName: activeVersion.packageName,
        tag: 'latest',
        version: activeVersion.version,
      })}`,
    );

    await expect(
      runSql(db()`UPDATE "npm_package_versions" SET "status" = ${'yanked'}
WHERE (("npm_package_versions"."package_name" = ${activeVersion.packageName}) AND ("npm_package_versions"."version" = ${activeVersion.version}))`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('cascades when the package is deleted', async () => {
    const packageRow = await seedPackage();
    const version = await seedPackageVersion({ packageName: packageRow.name, status: 'active' });
    await runSql(
      db()`INSERT INTO "npm_dist_tags" ${db().insert({ packageName: packageRow.name, tag: 'latest', version: version.version })}`,
    );
    await runSql(db()`DELETE FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageRow.name}`);

    const row = await runSql(
      Sql.first(
        { tag: distTags.fields.tag },
        db()`SELECT "npm_dist_tags"."tag"
FROM "npm_dist_tags"
WHERE "npm_dist_tags"."package_name" = ${packageRow.name}`,
      ),
    );
    expect(row).toBeUndefined();
  });
});

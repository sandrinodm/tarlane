import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import {
  applySchemaMigrations,
  db,
  seedOrganization,
  seedPackage,
  seedPackageVersion,
  uniqueName,
} from '../../../test/test-utils.ts';
import { packages } from './index.ts';

describe('packages schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the packages table', () => {
    expect(packages.tableName).toBe('npm_packages');
  });

  it('applies package metadata defaults', async () => {
    const name = uniqueName('defaults-package');
    await runSql(db()`INSERT INTO "npm_packages" ${db().insert({ name, normalizedName: name })}`);

    const row = await runSql(
      Sql.first(
        {
          visibility: packages.fields.visibility,
          keywordsJson: packages.fields.keywordsJson,
          maintainersJson: packages.fields.maintainersJson,
          metadataRev: packages.fields.metadataRev,
          createdAt: packages.fields.createdAt,
          updatedAt: packages.fields.updatedAt,
        },
        db()`SELECT "npm_packages"."visibility",
  "npm_packages"."keywords_json" AS "keywordsJson",
  "npm_packages"."maintainers_json" AS "maintainersJson",
  "npm_packages"."metadata_rev" AS "metadataRev",
  "npm_packages"."created_at" AS "createdAt",
  "npm_packages"."updated_at" AS "updatedAt"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${name}`,
      ),
    );
    expect(row).toMatchObject({
      visibility: 'private',
      keywordsJson: '[]',
      maintainersJson: '[]',
      metadataRev: '0-0000000000000000',
      createdAt: expect.any(Number),
      updatedAt: expect.any(Number),
    });
  });

  it('enforces normalized name uniqueness', async () => {
    const normalizedName = uniqueName('normalized-package');
    await runSql(
      db()`INSERT INTO "npm_packages" ${db().insert({ name: `${normalizedName}-a`, normalizedName })}`,
    );

    await expect(
      runSql(
        db()`INSERT INTO "npm_packages" ${db().insert({ name: `${normalizedName}-b`, normalizedName })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('rejects unsupported visibility, invalid JSON, oversized README, and strict type mismatches', async () => {
    await expect(
      runSql(db()`INSERT INTO "npm_packages" ("name", "normalized_name", "visibility")
VALUES (${uniqueName('bad-visibility')}, ${uniqueName('bad-visibility-normalized')}, ${'internal'})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "npm_packages" ${db().insert({
          name: uniqueName('bad-repository-json'),
          normalizedName: uniqueName('bad-repository-json-normalized'),
          repositoryJson: 'not-json',
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "npm_packages" ${db().insert({
          name: uniqueName('bad-readme'),
          normalizedName: uniqueName('bad-readme-normalized'),
          readme: 'x'.repeat(262_145),
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(db()`INSERT INTO "npm_packages" ("name", "normalized_name", "created_at")
VALUES (${uniqueName('bad-created-at')}, ${uniqueName('bad-created-at-normalized')}, ${'not-an-integer'})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('rejects package organization ids that do not exist', async () => {
    const scope = '@missing';
    await expect(
      runSql(
        db()`INSERT INTO "npm_packages" ${db().insert({
          name: `${scope}/package`,
          normalizedName: `${scope}/package`,
          scope,
          organizationId: 'org_missing',
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('rejects package organization ids that do not match the package scope', async () => {
    const organization = await seedOrganization();
    const scope = `@${uniqueName('other').replaceAll('-', '').toLowerCase()}`;
    await expect(
      runSql(
        db()`INSERT INTO "npm_packages" ${db().insert({
          name: `${scope}/widget`,
          normalizedName: `${scope}/widget`,
          scope,
          organizationId: organization.id,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('keeps latest_version tied to the active latest dist-tag target', async () => {
    const packageRow = await seedPackage();
    const inactiveVersion = await seedPackageVersion({
      packageName: packageRow.name,
      version: '1.0.0',
    });
    const activeVersion = await seedPackageVersion({
      packageName: packageRow.name,
      version: '1.0.1',
      status: 'active',
    });
    const nextActiveVersion = await seedPackageVersion({
      packageName: packageRow.name,
      version: '1.0.2',
      status: 'active',
    });

    await expect(
      runSql(db()`UPDATE "npm_packages" SET "latest_version" = ${uniqueName('missing-version')}
WHERE "npm_packages"."name" = ${packageRow.name}`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(db()`UPDATE "npm_packages" SET "latest_version" = ${inactiveVersion.version}
WHERE "npm_packages"."name" = ${packageRow.name}`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(db()`UPDATE "npm_packages" SET "latest_version" = ${activeVersion.version}
WHERE "npm_packages"."name" = ${packageRow.name}`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await runSql(
      db()`INSERT INTO "npm_dist_tags" ${db().insert({ packageName: packageRow.name, tag: 'latest', version: activeVersion.version })}`,
    );

    const row = await runSql(
      Sql.first(
        { latestVersion: packages.fields.latestVersion },
        db()`SELECT "npm_packages"."latest_version" AS "latestVersion"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageRow.name}`,
      ),
    );
    expect(row?.latestVersion).toBe(activeVersion.version);

    await runSql(db()`UPDATE "npm_dist_tags" SET "version" = ${nextActiveVersion.version}
WHERE "npm_dist_tags"."package_name" = ${packageRow.name}`);

    const movedRow = await runSql(
      Sql.first(
        { latestVersion: packages.fields.latestVersion },
        db()`SELECT "npm_packages"."latest_version" AS "latestVersion"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageRow.name}`,
      ),
    );
    expect(movedRow?.latestVersion).toBe(nextActiveVersion.version);

    await runSql(db()`DELETE FROM "npm_dist_tags"
WHERE "npm_dist_tags"."package_name" = ${packageRow.name}`);

    const deletedRow = await runSql(
      Sql.first(
        { latestVersion: packages.fields.latestVersion },
        db()`SELECT "npm_packages"."latest_version" AS "latestVersion"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageRow.name}`,
      ),
    );
    expect(deletedRow?.latestVersion).toBeNull();
  });
});

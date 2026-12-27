import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import {
  applySchemaMigrations,
  db,
  seedPackageVersion,
  uniqueName,
} from '../../../test/test-utils.ts';
import { searchTokens } from './index.ts';

describe('search tokens schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the search_tokens table', () => {
    expect(searchTokens.tableName).toBe('npm_search_tokens');
  });

  it('applies search token defaults', async () => {
    const version = await seedPackageVersion();
    await runSql(
      db()`INSERT INTO "npm_search_tokens" ${db().insert({ token: 'registry', packageName: version.packageName, version: version.version })}`,
    );

    const row = await runSql(
      Sql.first(
        {
          weight: searchTokens.fields.weight,
          createdAt: searchTokens.fields.createdAt,
        },
        db()`SELECT "npm_search_tokens"."weight", "npm_search_tokens"."created_at" AS "createdAt"
FROM "npm_search_tokens"
WHERE (("npm_search_tokens"."token" = ${'registry'}) AND ("npm_search_tokens"."package_name" = ${version.packageName}) AND ("npm_search_tokens"."version" = ${version.version}))`,
      ),
    );
    expect(row).toMatchObject({
      weight: 1,
      createdAt: expect.any(Number),
    });
  });

  it('enforces one token row per token package and version', async () => {
    const version = await seedPackageVersion();
    await runSql(
      db()`INSERT INTO "npm_search_tokens" ${db().insert({ token: 'registry', packageName: version.packageName, version: version.version })}`,
    );

    await expect(
      runSql(
        db()`INSERT INTO "npm_search_tokens" ${db().insert({ token: 'registry', packageName: version.packageName, version: version.version })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('requires a package version and cascades when the version is deleted', async () => {
    const version = await seedPackageVersion();
    await expect(
      runSql(
        db()`INSERT INTO "npm_search_tokens" ${db().insert({
          token: 'missing',
          packageName: version.packageName,
          version: uniqueName('missing-version'),
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await runSql(
      db()`INSERT INTO "npm_search_tokens" ${db().insert({ token: 'registry', packageName: version.packageName, version: version.version })}`,
    );
    await runSql(db()`DELETE FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${version.packageName}) AND ("npm_package_versions"."version" = ${version.version}))`);

    const row = await runSql(
      Sql.first(
        { token: searchTokens.fields.token },
        db()`SELECT "npm_search_tokens"."token"
FROM "npm_search_tokens"
WHERE (("npm_search_tokens"."token" = ${'registry'}) AND ("npm_search_tokens"."package_name" = ${version.packageName}) AND ("npm_search_tokens"."version" = ${version.version}))`,
      ),
    );
    expect(row).toBeUndefined();
  });
});

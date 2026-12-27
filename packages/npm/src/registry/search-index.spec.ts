import * as schema from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { createMigratedSqliteDatabase, makeSqliteD1Adapter } from '@tarlane/db/test';
import { runSql, testClient } from '@tarlane/db/test/client';
import { describe, expect, it, onTestFinished } from 'vite-plus/test';

import { reindexNpmPackage } from './search-index.ts';

/**
 * Seeds a package with one active version and returns the Effect SQL database (typed as D1, with a
 * batch callback) plus the package name.
 */
async function seedSearchablePackage() {
  const sqlite = createMigratedSqliteDatabase();
  onTestFinished(() => sqlite.close());
  const db = testClient(makeSqliteD1Adapter(sqlite, () => {}));
  const name = `search-clock-${crypto.randomUUID()}`;
  const manifestJson = JSON.stringify({
    name,
    version: '1.0.0',
    description: 'left pad strings',
    keywords: ['pad'],
  });
  await runSql(
    db`INSERT INTO "npm_packages" ${db.insert({ name, normalizedName: name, scope: null, visibility: 'public' })}`,
  );
  await runSql(
    db`INSERT INTO "npm_package_versions" ${db.insert({
      packageName: name,
      version: '1.0.0',
      status: 'active',
      manifestJson,
      abbreviatedManifestJson: manifestJson,
      activatedAt: 1,
    })}`,
  );

  return {
    db,
    name,
    read: () =>
      runSql(
        Sql.readRows(
          schema.searchTokens,
          db`SELECT *
FROM "npm_search_tokens"`,
        ),
      ),
  };
}

describe('reindexNpmPackage', () => {
  it('clears tokens when no active version remains', async () => {
    const { db, name, read } = await seedSearchablePackage();
    await runSql(reindexNpmPackage(db, name));
    expect((await read()).length).toBeGreaterThan(0);

    await runSql(
      db`UPDATE npm_package_versions SET status = 'yanked' WHERE package_name = ${name}`,
    );
    await runSql(reindexNpmPackage(db, name));
    expect(await read()).toEqual([]);
  });

  it('stamps the new tokens with the supplied time', async () => {
    const { db, name, read } = await seedSearchablePackage();
    await runSql(reindexNpmPackage(db, name, 1_700_000_000));

    const rows = await read();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.packageName === name && row.createdAt === 1_700_000_000)).toBe(
      true,
    );
  });

  it('defaults to the wall clock when no time is given', async () => {
    const { db, name, read } = await seedSearchablePackage();
    const before = Math.floor(Date.now() / 1000);

    await runSql(reindexNpmPackage(db, name));

    const after = Math.floor(Date.now() / 1000);
    const rows = await read();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.createdAt >= before && row.createdAt <= after)).toBe(true);
  });

  it('replaces earlier tokens and uses the newer time', async () => {
    const { db, name, read } = await seedSearchablePackage();
    await runSql(reindexNpmPackage(db, name, 100));
    await runSql(reindexNpmPackage(db, name, 200));

    expect((await read()).every((row) => row.createdAt === 200)).toBe(true);
  });
});

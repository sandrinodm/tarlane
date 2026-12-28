import type * as schema from '@tarlane/db';
import type { Insert } from '@tarlane/db';
import type { DatabaseClient } from '@tarlane/db/d1';
/// <reference types="node" />
import type { DatabaseSync } from 'node:sqlite';

import * as Sql from '@tarlane/db/sql';
import { createMigratedSqliteDatabase, makeSqliteD1Adapter } from '@tarlane/db/test';
import { runSql, testClient } from '@tarlane/db/test/client';

/**
 * Unix timestamp, in seconds, stamped on every row the seed helpers insert, so tests can compare
 * against one known value.
 */
const FIXTURE_TIMESTAMP_SECONDS = 100;

/**
 * Effect SQL database surface used by registry management unit tests.
 */
export type RegistryManagementTestDb = DatabaseClient;

/**
 * In-memory database fixture used by registry management unit tests.
 */
export type RegistryManagementFixture = {
  /**
   * Raw in-memory SQLite database handle.
   */
  sqliteDb: DatabaseSync;

  /**
   * Effect SQL database handle for test setup assertions.
   */
  db: RegistryManagementTestDb;

  /**
   * SQL statements executed through the Effect SQL driver.
   */
  sqlStatements: Array<string>;

  /**
   * Closes the in-memory database.
   */
  close: () => void;
};

/**
 * Minimal package manifest object serialized by {@link seedPackageVersion}.
 */
type SeedPackageManifest = {
  /**
   * Package name.
   */
  name: string;

  /**
   * Version string.
   */
  version: string;

  /**
   * Optional deprecation message.
   */
  deprecated?: string;
};

/**
 * Creates an in-memory registry management database fixture.
 */
export function createRegistryManagementFixture(): RegistryManagementFixture {
  const sqliteDb = createMigratedSqliteDatabase();
  const sqlStatements: Array<string> = [];
  const binding = makeSqliteD1Adapter(sqliteDb, (sql) => sqlStatements.push(sql));
  const db = testClient(binding);
  return {
    sqliteDb,
    db,
    sqlStatements,
    /**
     * Closes the in-memory SQLite database.
     */
    close: () => sqliteDb.close(),
  };
}

/**
 * Inserts any number of rows with the same keys, split into statements that stay within D1's
 * bound-parameter limit.
 */
export async function seedRows(
  db: RegistryManagementTestDb,
  tableName: string,
  rows: ReadonlyArray<Record<string, string | number | null>>,
): Promise<void> {
  const size = Sql.rowsPerStatement(Object.keys(rows[0] ?? {}).length);
  await runSql(
    db.batch(
      Sql.chunk(rows, size).map(
        (group) => db`INSERT INTO ${db(tableName)} ${db.insert(Sql.nonEmpty(group))}`,
      ),
    ),
  );
}

/**
 * Inserts a package row for registry management tests.
 */
export async function seedRegistryPackage(
  db: RegistryManagementTestDb,
  input: { packageName?: string; normalizedName?: string; scope?: string | null } = {},
): Promise<void> {
  await runSql(
    db`INSERT INTO "npm_packages" ${db.insert({
      name: input.packageName ?? '@acme/widget',
      normalizedName: input.normalizedName ?? input.packageName ?? '@acme/widget',
      scope: input.scope ?? '@acme',
      visibility: 'private',
      updatedAt: FIXTURE_TIMESTAMP_SECONDS,
    })}`,
  );
}

/**
 * Inserts a dashboard user row for registry management tests.
 */
export async function seedRegistryUser(
  db: RegistryManagementTestDb,
  input: {
    id?: string;
    email?: string;
    displayName?: string | null;
    role?: 'admin' | 'member';
  } = {},
): Promise<void> {
  const row: Insert<typeof schema.users> = {
    id: input.id ?? 'operator-a',
    email: input.email ?? 'operator@example.com',
    displayName: input.displayName ?? null,
    role: input.role ?? 'admin',
    createdAt: FIXTURE_TIMESTAMP_SECONDS,
    updatedAt: FIXTURE_TIMESTAMP_SECONDS,
  };
  await runSql(db`INSERT INTO "users" ${db.insert(row)}`);
}

/**
 * Inserts an active package version row for registry management tests.
 */
export async function seedPackageVersion(
  db: RegistryManagementTestDb,
  version: string,
  input:
    | string
    | null
    | {
        packageName?: string;
        status?: 'publishing' | 'active' | 'failed' | 'yanked';
        deprecated?: string | null;
        publishAttemptId?: string | null;
      } = {},
): Promise<void> {
  const options = typeof input === 'object' && input !== null ? input : { deprecated: input };
  const packageName = options.packageName ?? '@acme/widget';
  const status = options.status ?? 'active';
  const deprecated = options.deprecated ?? null;
  const manifest: SeedPackageManifest = {
    name: packageName,
    version,
  };
  if (deprecated !== null) {
    manifest.deprecated = deprecated;
  }

  await runSql(
    db`INSERT INTO "npm_package_versions" ${db.insert({
      packageName,
      version,
      status,
      manifestJson: JSON.stringify(manifest),
      abbreviatedManifestJson: JSON.stringify(manifest),
      keywordsJson: '[]',
      deprecated,
      publishAttemptId: options.publishAttemptId ?? null,
      createdAt: FIXTURE_TIMESTAMP_SECONDS,
      activatedAt: status === 'active' ? FIXTURE_TIMESTAMP_SECONDS : null,
    })}`,
  );
}

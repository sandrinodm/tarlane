import type { DatabaseSync } from 'node:sqlite';

import { Context, Effect, Layer } from 'effect';

import { Database, makeDatabase } from '../d1.ts';
import { testClient } from './client.ts';
import { createMigratedSqliteDatabase, makeSqliteD1Adapter } from './test-utils.ts';

/**
 * Handle behind `layerTestDatabase`, for seeding and assertions.
 */
export type TestDatabase = {
  /**
   * Raw in-memory SQLite handle, for assertions and seeding with plain SQL.
   */
  readonly sqlite: DatabaseSync;

  /**
   * Every SQL statement executed through Effect SQL, in order.
   */
  readonly statements: ReadonlyArray<string>;
};

/**
 * Service giving tests access to the handle behind `layerTestDatabase`.
 */
export class TestDatabaseRef extends Context.Service<TestDatabaseRef, TestDatabase>()(
  '@tarlane/db/test/TestDatabaseRef',
) {}

/**
 * `Database` over a migrated in-memory `node:sqlite` database. Node only.
 *
 * The real SQL migrations are applied, queries go through the same `makeDatabase` wrapper as
 * production so failures are `DatabaseError`, and the database is closed when the layer's scope
 * closes. Raw D1 statements (`Database.d1`) are not supported and fail with a clear message. Read
 * `TestDatabaseRef` for the raw handle and the executed statements.
 */
export const layerTestDatabase: Layer.Layer<Database | TestDatabaseRef> = Layer.effectContext(
  Effect.gen(function* () {
    const sqlite = yield* Effect.acquireRelease(
      Effect.sync(createMigratedSqliteDatabase),
      (handle) => Effect.sync(() => handle.close()),
    );
    const statements: Array<string> = [];
    const client = testClient(makeSqliteD1Adapter(sqlite, (sql) => statements.push(sql)));
    return Context.make(Database, makeDatabase(client, makeUnsupportedD1Database())).pipe(
      Context.add(TestDatabaseRef, { sqlite, statements }),
    );
  }),
);

/**
 * Throws for raw `Database.d1` calls on the SQLite test database.
 */
function failUnsupportedD1(): never {
  throw new Error('raw D1 statements are not supported by the test database');
}

/**
 * Rejects raw `Database.d1` calls on the SQLite test database with a clear message.
 */
function makeUnsupportedD1Database(): D1Database {
  const legacyDump = { dump: failUnsupportedD1 };
  return {
    prepare: failUnsupportedD1,
    batch: failUnsupportedD1,
    exec: failUnsupportedD1,
    withSession: failUnsupportedD1,
    ...legacyDump,
  };
}

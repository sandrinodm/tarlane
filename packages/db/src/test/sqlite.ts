import type { D1Database, D1Result, D1PreparedStatement } from '@cloudflare/workers-types';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

import { D1_MAX_PARAMETERS } from '../sql.ts';
import { testClient } from './client.ts';

/**
 * Bind Effect SQL to a disposable migrated SQLite database.
 */
export function sqliteClient(sqlite: DatabaseSync) {
  return testClient(makeSqliteD1Adapter(sqlite, () => {}));
}

/**
 * Rejects `D1PreparedStatement.first`, which the Effect D1 client does not use.
 */
function unsupportedD1First(): Promise<never> {
  return Promise.reject(new Error('D1PreparedStatement.first is not used by Effect SQL'));
}

/**
 * Rejects `D1Database.dump` on the SQLite test adapter.
 */
function unsupportedAdapterDump(): Promise<never> {
  return Promise.reject(new Error('D1Database.dump is not supported by the test adapter'));
}

/**
 * Converts an Effect SQL bind parameter into a value `node:sqlite` accepts. `bigint` and non-finite
 * numbers are refused: SQLite takes them, but D1 rejects the first and stores the second as NULL.
 */
function toSqlInputValue(value: unknown): SQLInputValue {
  if (
    value === null ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return value;
  }

  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }

  if (typeof value === 'boolean') {
    return value ? 1 : 0;
  }

  throw new TypeError(`Unsupported D1 bind parameter: ${typeof value}`);
}

/**
 * Builds D1 metadata for a completed SQLite statement.
 */
function makeD1Meta(changes: number, lastRowId: number) {
  return {
    duration: 0,
    size_after: 0,
    rows_read: 0,
    rows_written: changes,
    last_row_id: lastRowId,
    changed_db: changes > 0,
    changes,
  };
}

/**
 * Copies SQLite rows into a caller-typed array without losing runtime values such as binary blobs.
 */
function typedRows<T>(rows: ReadonlyArray<unknown>): Array<T> {
  const target: Array<T> = [];
  return Object.assign(target, rows);
}

/**
 * Synchronous executor stored alongside each prepared statement so `batch` can run statements
 * inside one SQLite transaction.
 */
type BatchExecutor = <T>() => D1Result<T>;

/**
 * Adapts a `node:sqlite` `DatabaseSync` handle to the `D1Database` contract the Effect D1 driver
 * uses (`prepare`, `bind`, `run`, `all`, `raw`, and transactional `batch`). A statement that binds
 * more than {@link D1_MAX_PARAMETERS} values fails, as it does on D1.
 */
export function makeSqliteD1Adapter(
  sqliteDb: DatabaseSync,
  onSql: (sql: string) => void,
): D1Database {
  const batchExecutors = new WeakMap<D1PreparedStatement, BatchExecutor>();
  const counters = sqliteDb.prepare(
    'SELECT total_changes() AS total, changes() AS changes, last_insert_rowid() AS last_row_id',
  );

  /**
   * Reports a statement and prepares it, unless it binds more values than D1 allows.
   */
  function prepareStatement(sql: string, boundParams: ReadonlyArray<SQLInputValue>) {
    onSql(sql);
    if (boundParams.length > D1_MAX_PARAMETERS) {
      throw new Error(
        `D1_ERROR: too many SQL variables (${boundParams.length} > ${D1_MAX_PARAMETERS}): SQLITE_ERROR`,
      );
    }

    return sqliteDb.prepare(sql);
  }

  /**
   * Builds a `D1PreparedStatement` bound to `sql` and `boundParams`.
   */
  function createPreparedStatement(
    sql: string,
    boundParams: ReadonlyArray<SQLInputValue>,
  ): D1PreparedStatement {
    /**
     * Runs the prepared statement and returns rows as plain objects wrapped in a `D1Result`.
     */
    const executeAll = <T>(): D1Result<T> => {
      const statement = prepareStatement(sql, boundParams);
      const totalBefore = counters.get()?.total;
      const rows = statement.all(...boundParams);
      const after = counters.get();
      // `changes()` keeps the count of the last write, so a read must not report it.
      const changes = after?.total === totalBefore ? 0 : Number(after?.changes);
      return {
        success: true,
        meta: makeD1Meta(changes, Number(after?.last_row_id)),
        results: typedRows<T>(rows),
      };
    };

    /**
     * Runs the prepared statement and returns raw tuple rows, optionally preceded by column names.
     */
    function raw<T = Array<unknown>>(options: {
      columnNames: true;
    }): Promise<[Array<string>, ...Array<T>]>;
    /**
     * Read raw rows without column names.
     */
    function raw<T = Array<unknown>>(options?: { columnNames?: false }): Promise<Array<T>>;
    /**
     * Run the SQLite statement and honor the requested header mode.
     */
    function raw<T = Array<unknown>>(options?: {
      columnNames?: boolean;
    }): Promise<Array<T> | [Array<string>, ...Array<T>]> {
      const statement = prepareStatement(sql, boundParams);
      statement.setReturnArrays(true);
      const rows = typedRows<T>(statement.all(...boundParams));
      if (options?.columnNames === true) {
        const columns = statement.columns().map((column) => column.name);
        return Promise.resolve([columns, ...rows]);
      }

      return Promise.resolve(rows);
    }

    const prepared: D1PreparedStatement = {
      bind: (...values) => createPreparedStatement(sql, values.map(toSqlInputValue)),
      first: unsupportedD1First,
      run: () => {
        const statement = prepareStatement(sql, boundParams);
        const info = statement.run(...boundParams);
        return Promise.resolve({
          success: true,
          meta: makeD1Meta(Number(info.changes), Number(info.lastInsertRowid)),
          results: [],
        });
      },
      all: <T>() => Promise.resolve(executeAll<T>()),
      raw,
    };
    batchExecutors.set(prepared, executeAll);
    return prepared;
  }

  const legacyDump = { dump: unsupportedAdapterDump };
  return {
    prepare: (query) => createPreparedStatement(query, []),
    batch: <T>(statements: Array<D1PreparedStatement>): Promise<Array<D1Result<T>>> => {
      sqliteDb.exec('BEGIN');
      try {
        const results: Array<D1Result<T>> = [];
        for (const statement of statements) {
          const execute = batchExecutors.get(statement);
          if (execute === undefined) {
            throw new Error('Unknown D1PreparedStatement passed to test database batch');
          }

          results.push(execute<T>());
        }

        sqliteDb.exec('COMMIT');
        return Promise.resolve(results);
      } catch (error) {
        sqliteDb.exec('ROLLBACK');
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
    exec: () => Promise.reject(new Error('D1Database.exec is not supported by the test adapter')),
    withSession: () => {
      throw new Error('D1Database.withSession is not supported by the test adapter');
    },
    ...legacyDump,
  };
}

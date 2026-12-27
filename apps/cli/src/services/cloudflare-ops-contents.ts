import type { HttpClient } from 'effect/http';

import { Effect, Schema } from 'effect';

import type { ResolvedCloudflareTarget } from './auth.ts';

import { CliOperatorError } from '../errors.ts';
import { cfRequestJsonIfExists } from './cloudflare-ops-http.ts';
import { R2ObjectsResponseSchema } from './cloudflare-ops-schemas.ts';

/**
 * Registry tables whose rows an operator would miss, with the number of rows a fresh install
 * creates on its own. The first admin is seeded into `users`.
 */
const OPERATOR_TABLES: ReadonlyMap<string, number> = new Map([
  ['users', 1],
  ['user_identities', 0],
  ['npm_packages', 0],
  ['npm_organizations', 0],
  ['npm_tokens', 0],
  ['docker_repositories', 0],
  ['docker_credentials', 0],
  ['workloads', 0],
]);

/**
 * Operator data found in the storage of a stage.
 */
export interface StorageContents {
  /**
   * Row counts of the database tables that hold more than a fresh install creates.
   */
  readonly databaseRows: ReadonlyArray<{ readonly table: string; readonly count: number }>;

  /**
   * Names of the buckets that hold at least one object.
   */
  readonly nonEmptyBuckets: ReadonlyArray<string>;
}

/**
 * Row listing one table of the database.
 */
const TableNameRow = Schema.Struct({
  /**
   * Table name.
   */
  name: Schema.String,
});

/**
 * Builds the response schema of a D1 query whose rows match `row`.
 */
function d1QueryResponse<S extends Schema.Decoder<unknown>>(row: S) {
  return Schema.Struct({
    /**
     * Cloudflare API success indicator.
     */
    success: Schema.Boolean,

    /**
     * One result per statement.
     */
    result: Schema.optional(
      Schema.Array(
        Schema.Struct({
          /**
           * Statement execution success flag.
           */
          success: Schema.optional(Schema.Boolean),

          /**
           * Rows returned by the statement.
           */
          results: Schema.optional(Schema.Array(row)),
        }),
      ),
    ),
  });
}

/**
 * Runs one fixed read-only D1 query. Returns `undefined` when the database doesn't exist.
 */
const queryDatabase = Effect.fnUntraced(function* <S extends Schema.Decoder<unknown>>(
  client: HttpClient.HttpClient,
  params: {
    readonly target: ResolvedCloudflareTarget;
    readonly databaseId: string;
    readonly sql: string;
    readonly row: S;
  },
) {
  const { target, databaseId, sql, row } = params;
  const decoded = yield* cfRequestJsonIfExists(client, {
    target,
    method: 'POST',
    path: `/accounts/${encodeURIComponent(target.accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`,
    body: { sql },
    schema: d1QueryResponse(row),
    operation: `D1 contents check (${databaseId})`,
  });
  if (decoded === undefined) {
    return undefined;
  }

  const statement = decoded.result?.[0];
  if (!decoded.success || statement?.success === false || statement?.results === undefined) {
    return yield* new CliOperatorError({
      reason: 'cloudflare_api_failed',
      message: `Could not read the contents of D1 database "${databaseId}".`,
    });
  }

  return statement.results;
});

/**
 * Counts the operator rows in a stage database. Tables that an interrupted first install never
 * created are skipped.
 */
const cfCountOperatorRows = Effect.fnUntraced(function* (
  client: HttpClient.HttpClient,
  target: ResolvedCloudflareTarget,
  databaseId: string,
): Effect.fn.Return<StorageContents['databaseRows'], CliOperatorError> {
  const tables = yield* queryDatabase(client, {
    target,
    databaseId,
    sql: "SELECT name FROM sqlite_master WHERE type = 'table'",
    row: TableNameRow,
  });
  const existing = new Set(tables?.map((table) => table.name));
  const counted = [...OPERATOR_TABLES.keys()].filter((table) => existing.has(table));
  if (counted.length === 0) {
    return [];
  }

  const columns = counted.map((table) => `(SELECT COUNT(*) FROM ${table}) AS ${table}`);
  const rows = yield* queryDatabase(client, {
    target,
    databaseId,
    sql: `SELECT ${columns.join(', ')}`,
    row: Schema.Record(Schema.String, Schema.Number),
  });
  const counts = rows?.[0];
  if (counts === undefined) {
    return yield* new CliOperatorError({
      reason: 'cloudflare_api_failed',
      message: `Could not count the rows of D1 database "${databaseId}".`,
    });
  }

  return counted
    .values()
    .map((table) => ({ table, count: counts[table] ?? 0 }))
    .filter(({ table, count }) => count > (OPERATOR_TABLES.get(table) ?? 0))
    .toArray();
});

/**
 * Checks whether a bucket holds at least one object. A bucket that doesn't exist holds none.
 */
const cfBucketHasObjects = Effect.fnUntraced(function* (
  client: HttpClient.HttpClient,
  target: ResolvedCloudflareTarget,
  bucketName: string,
): Effect.fn.Return<boolean, CliOperatorError> {
  const decoded = yield* cfRequestJsonIfExists(client, {
    target,
    method: 'GET',
    path: `/accounts/${encodeURIComponent(target.accountId)}/r2/buckets/${encodeURIComponent(bucketName)}/objects?per_page=1`,
    schema: R2ObjectsResponseSchema,
    operation: `R2 contents check (${bucketName})`,
  });
  if (decoded === undefined) {
    return false;
  }

  if (!decoded.success || decoded.result === undefined) {
    return yield* new CliOperatorError({
      reason: 'cloudflare_api_failed',
      message: `Could not read the contents of R2 bucket "${bucketName}".`,
    });
  }

  return decoded.result.length > 0 || decoded.result_info?.is_truncated === true;
});

/**
 * Looks for operator data in the D1 databases and R2 buckets of a stage. A missing resource holds
 * none. A stage has one of each, or a few when a replacement was interrupted.
 */
export const cfInspectStorageContents = Effect.fn('CloudflareOps.cfInspectStorageContents')(
  function* (
    client: HttpClient.HttpClient,
    params: {
      readonly target: ResolvedCloudflareTarget;
      readonly databaseIds: ReadonlyArray<string>;
      readonly bucketNames: ReadonlyArray<string>;
    },
  ): Effect.fn.Return<StorageContents, CliOperatorError> {
    const { target, databaseIds, bucketNames } = params;
    const [databaseRows, nonEmptyBuckets] = yield* Effect.all(
      [
        Effect.forEach(databaseIds, (id) => cfCountOperatorRows(client, target, id), {
          concurrency: 2,
        }),
        Effect.filter(bucketNames, (name) => cfBucketHasObjects(client, target, name), {
          concurrency: 2,
        }),
      ],
      { concurrency: 2 },
    );
    return { databaseRows: databaseRows.flat(), nonEmptyBuckets };
  },
);

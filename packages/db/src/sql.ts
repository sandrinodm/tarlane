import type { D1Client } from '@effect/sql-d1';
import type { SqlError } from 'effect/sql/SqlError';

import { Array as Arr, Effect, Schema } from 'effect';
import * as Statement from 'effect/sql/Statement';

/**
 * The native Effect SQL client for one D1 binding.
 */
export type Client = D1Client.D1Client;

/**
 * An interpolatable, parameterized piece of SQLite syntax.
 */
export type Fragment = Statement.Fragment;

/**
 * D1's bound parameter limit applies to each statement, including statements in a batch.
 */
export const D1_MAX_PARAMETERS = 100;

/**
 * Maximum rows that fit after accounting for bindings outside the repeated part of a statement.
 */
export function rowsPerStatement(perRow: number, fixed: number = 0): number {
  if (
    !Number.isInteger(perRow) ||
    perRow < 1 ||
    !Number.isInteger(fixed) ||
    fixed < 0 ||
    perRow + fixed > D1_MAX_PARAMETERS
  ) {
    throw new RangeError('The D1 parameter budget must allow at least one row');
  }

  return Math.floor((D1_MAX_PARAMETERS - fixed) / perRow);
}

/**
 * Leave ten bindings for filters and updates when splitting ordinary IN lists.
 */
const DEFAULT_CHUNK_SIZE = D1_MAX_PARAMETERS - 10;

/**
 * Split values in order. For multi-column rows, pass the result of rowsPerStatement.
 */
export function chunk<A>(values: ReadonlyArray<A>, size: number = DEFAULT_CHUNK_SIZE) {
  if (!Number.isInteger(size) || size < 1 || size > D1_MAX_PARAMETERS) {
    throw new RangeError('Invalid D1 statement chunk size');
  }

  return Arr.chunksOf(values, size);
}

/**
 * Format application property names for SQLite identifiers in insert and update records.
 */
export function columnName(name: string) {
  if (name === 'providerClaims') {
    return 'provider_claims_json';
  }
  if (name === 'bypass2fa') {
    return 'bypass_2fa';
  }

  return name.replaceAll(/[A-Z]/gu, (letter) => '_' + letter.toLowerCase());
}

/**
 * Restore the field names used by row schemas before decoding D1 results.
 */
export function propertyName(name: string) {
  if (name === 'provider_claims_json') {
    return 'providerClaims';
  }
  if (name === 'bypass_2fa') {
    return 'bypass2fa';
  }

  return name.replaceAll(/_([a-z])/gu, (_, letter: string) => letter.toUpperCase());
}

/**
 * Build a reusable fragment outside a connection scope. Only static template text is literal SQL.
 * Values are bound parameters unless they are SQL fragments.
 */
export function sql(parts: TemplateStringsArray, ...values: ReadonlyArray<unknown>): Fragment {
  const segments: Array<Statement.Segment> = [Statement.literal(parts[0] ?? '')];
  for (const [index, value] of values.entries()) {
    if (Statement.isFragment(value)) {
      segments.push(...value.segments);
    } else {
      segments.push(Statement.parameter(value));
    }

    segments.push(Statement.literal(parts[index + 1] ?? ''));
  }

  return Statement.fragment(segments);
}

/**
 * A variable number of bound values, including an empty IN list.
 */
export function list(values: ReadonlyArray<unknown> | { readonly statement: Fragment }) {
  if ('statement' in values) {
    return sql`(${values.statement})`;
  }

  return Statement.fragment([Statement.arrayHelper(values)]);
}

/**
 * Combine optional filters without ever interpolating untrusted SQL text.
 */
export function and(...conditions: ReadonlyArray<Fragment | undefined>) {
  return Statement.and(conditions.filter((condition) => condition !== undefined));
}

/**
 * Disjunctions with no matching alternatives deny access.
 */
export function or(...conditions: ReadonlyArray<Fragment | undefined>) {
  const clauses = conditions.filter((condition) => condition !== undefined);
  return clauses.length === 0 ? sql`0` : Statement.or(clauses);
}

/**
 * An executable read retains its statement and decoder for use in a D1 batch.
 */
export function readRows<A>(schema: Schema.Decoder<A>, statement: Statement.Statement<unknown>) {
  const decode = Schema.decodeUnknownEffect(Schema.Array(schema));
  /**
   * Apply the same column mapping and validation to individual queries and batch results.
   */
  const read = (values: ReadonlyArray<unknown>) => {
    const input =
      'tableName' in schema
        ? values.map((value) =>
            typeof value === 'object' && value !== null
              ? Object.fromEntries(
                  Object.entries(value).map(([name, field]) => [propertyName(name), field]),
                )
              : value,
          )
        : values;
    return Effect.map(decode(input), (result) => [...result]);
  };
  return Object.assign(Effect.flatMap(statement, read), { statement, read });
}

/**
 * Read a single projected row, with the same schema check as a result set.
 */
export function readFirst<A>(schema: Schema.Decoder<A>, statement: Statement.Statement<unknown>) {
  return Effect.map(readRows(schema, statement), (result) => result[0]);
}

/**
 * Decode aliased columns of a projection without requiring a full table row.
 */
export function rows<const F extends Readonly<Record<string, Schema.Decoder<unknown>>>>(
  fields: F,
  statement: Statement.Statement<unknown>,
) {
  return readRows(Schema.Struct(fields), statement);
}

/**
 * Decode the first result of a projected query, if present.
 */
export function first<const F extends Readonly<Record<string, Schema.Decoder<unknown>>>>(
  fields: F,
  statement: Statement.Statement<unknown>,
) {
  return readFirst(Schema.Struct(fields), statement);
}

/**
 * Either the driver rejected a statement or the returned data failed its schema.
 */
export type QueryError = SqlError | Schema.SchemaError;

/**
 * Either a native mutation or a read with its result schema.
 */
export type BatchItem = Statement.Statement<unknown> | ReturnType<typeof readRows<unknown>>;

/**
 * Run one atomic D1 batch, then decode its ordered results. No statements are executed separately
 * and a driver failure prevents decoding partial results.
 */
export function batch<const Items extends ReadonlyArray<BatchItem>>(
  client: Client,
  items: Items,
): Effect.Effect<{ [K in keyof Items]: Effect.Success<Items[K]> }, QueryError>;
/**
 * The D1 driver returns one result per input statement in the same order.
 */
export function batch(
  client: Client,
  items: ReadonlyArray<BatchItem>,
): Effect.Effect<ReadonlyArray<unknown>, QueryError> {
  const statements = items.map((item) => ('statement' in item ? item.statement : item));
  return Effect.flatMap(client.batch(statements), (results) =>
    Effect.forEach(
      items,
      (item, index) => {
        const result = results[index] ?? [];
        return 'statement' in item ? item.read(result) : Effect.succeed(result);
      },
      { concurrency: 1 },
    ),
  );
}

/**
 * Effect SQL multi-row inserts require at least one row.
 */
export function nonEmpty<A>(records: ReadonlyArray<A>) {
  if (!Arr.isReadonlyArrayNonEmpty(records)) {
    throw new RangeError('An insert requires at least one row');
  }

  return records;
}

/**
 * Quote a column from a schema-controlled list when building optimistic guards.
 */
export function column(key: string) {
  return Statement.fragment([Statement.identifier(key)]);
}

/**
 * Compile assignments containing both parameters and SQL expressions. The client's record helper
 * only binds scalar values, including in UPDATE batches.
 */
export function assignments(
  values: Readonly<Record<string, number | string | null | Fragment | undefined>>,
) {
  return Statement.csv(
    Object.entries(values)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => sql`${column(key)} = ${value}`),
  );
}

/**
 * Characters that are not part of a SQLite identifier, which a regex must escape.
 */
const NON_IDENTIFIER_CHARACTER_PATTERN = /[^A-Za-z0-9_]/g;

/**
 * How many `cause` links of an error chain are inspected before giving up.
 */
const MAX_CAUSE_CHAIN_DEPTH = 10;

/**
 * Whether an error, or any cause in its chain, is SQLite rejecting a write on the constraint named
 * `name` (`CHECK constraint failed: <name>`, as D1 reports it).
 *
 * The name must be followed by a non-identifier character, so a guard named `npm_revision_guard` is
 * not matched by `npm_revision_guard_v2`.
 */
export function isNamedConstraintViolation(error: unknown, name: string): boolean {
  const escapedName = name.replaceAll(NON_IDENTIFIER_CHARACTER_PATTERN, String.raw`\$&`);
  const pattern = new RegExp(`constraint failed: ${escapedName}(?![A-Za-z0-9_])`);
  let current = error;
  for (
    let depth = 0;
    depth < MAX_CAUSE_CHAIN_DEPTH && current !== undefined && current !== null;
    depth += 1
  ) {
    let message = '';
    if (current instanceof Error) {
      message = current.message;
    } else if (typeof current === 'string') {
      message = current;
    }

    if (pattern.test(message)) {
      return true;
    }

    current = current instanceof Error ? current.cause : undefined;
  }

  return false;
}

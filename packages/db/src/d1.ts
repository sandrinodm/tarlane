import { D1Client } from '@effect/sql-d1';
import { Context, Effect, Layer, Schema } from 'effect';
import * as Reactivity from 'effect/reactivity/Reactivity';
import { isSqlError } from 'effect/sql/SqlError';

import type { Client, QueryError } from './sql.ts';

import { columnName } from './sql.ts';

/**
 * Typed Effect SQL client bound to the shared Tarlane schema.
 */
export type DatabaseClient = Client;

/**
 * Raised when a D1 query or batch rejects.
 *
 * The driver error is kept as the cause so constraint violations can still be classified by callers
 * that need to map them onto protocol errors, but with the bound parameters removed. Some drivers
 * quote them (`Failed query: ...\nparams: ...`), and they can hold credentials, tokens or email
 * addresses that must not reach spans or logs. The message names the operation and the sanitized
 * message of the deepest cause.
 */
export class DatabaseError extends Schema.TaggedError<DatabaseError>()('DatabaseError', {
  /**
   * Short label for the failed query, used in logs and spans.
   */
  operation: Schema.String,

  /**
   * Underlying D1 or decoding failure, without bound parameters.
   */
  cause: Schema.Defect(),
}) {
  /**
   * Operation label plus the root cause message with bound parameters removed.
   */
  override get message(): string {
    const root = rootCause(this.cause);
    const detail = root instanceof Error ? withoutParams(root.message) : '';
    return detail === ''
      ? `Database operation ${this.operation} failed`
      : `Database operation ${this.operation} failed: ${detail}`;
  }
}

/**
 * Marker for a driver message that includes bound parameters.
 */
const PARAMS_MARKER = /\r?\nparams:[\s\S]*$/u;

/**
 * Cause levels sanitized below a failed call; deeper ones are dropped.
 */
const MAX_CAUSE_DEPTH = 8;

/**
 * A line of a V8 stack trace that names a call frame, as opposed to the `Error: message` header
 * line.
 */
const STACK_FRAME_LINE = /^\s+at /u;

/**
 * A message without quoted parameter values.
 */
function withoutParams(message: string): string {
  return message.replace(PARAMS_MARKER, '');
}

/**
 * The deepest error of a cause chain.
 */
function rootCause(error: unknown): Error | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }

  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current.cause instanceof Error; depth++) {
    current = current.cause;
  }

  return current;
}

/**
 * Copies a driver error chain without the bound parameters in any message, stack or `params` field.
 * An error that needs no change is kept as is, so its own fields (such as a D1 error code) survive;
 * one that does is rebuilt with only the same prototype, name and stack frames. A driver may also
 * reject with a plain string.
 */
function sanitizeDriverError<T>(error: T, depth = 0): T | Error | string {
  if (typeof error === 'string') {
    return withoutParams(error);
  }

  if (!(error instanceof Error)) {
    return error;
  }

  const cause = depth < MAX_CAUSE_DEPTH ? sanitizeDriverError(error.cause, depth + 1) : undefined;
  const message = withoutParams(error.message);
  if (message === error.message && cause === error.cause && !Object.hasOwn(error, 'params')) {
    return error;
  }

  const copy = new Error(message, cause === undefined ? undefined : { cause });
  const prototype: unknown = Object.getPrototypeOf(error);
  if (prototype === null || typeof prototype === 'object') {
    Object.setPrototypeOf(copy, prototype);
  }

  if (copy.name !== error.name) {
    copy.name = error.name;
  }

  const frames = (error.stack ?? '').split('\n').filter((line) => STACK_FRAME_LINE.test(line));
  copy.stack = [`${error.name}: ${message}`, ...frames].join('\n');
  return copy;
}

/**
 * Provides the native Effect D1 client and maps driver and decoding errors to safe failures.
 */
export class Database extends Context.Service<
  Database,
  {
    /**
     * Effect SQL client for building statements that are executed later, such as the members of an
     * atomic `batch`.
     */
    readonly client: DatabaseClient;

    /**
     * Runs one Effect SQL query or batch and maps rejections to `DatabaseError`.
     */
    readonly query: <A>(
      operation: string,
      run: (db: DatabaseClient) => Effect.Effect<A, QueryError>,
    ) => Effect.Effect<A, DatabaseError>;

    /**
     * Runs prepared SQL against the raw D1 binding for existing registry statements, mapping
     * rejections to `DatabaseError`.
     */
    readonly d1: <A>(
      operation: string,
      run: (binding: D1Database) => PromiseLike<A>,
    ) => Effect.Effect<A, DatabaseError>;
  }
>()('@tarlane/db/Database') {
  /**
   * Builds the service from a Worker D1 binding.
   */
  static layer(binding: D1Database): Layer.Layer<Database> {
    return Layer.effect(
      Database,
      Effect.gen(function* () {
        const client = yield* D1Client.make({
          db: binding,
          // Prepared D1 handles must not cross Worker request boundaries.
          prepareCacheSize: 0,
          transformQueryNames: columnName,
        });
        return makeDatabase(client, binding);
      }),
    ).pipe(Layer.provide(Reactivity.layer));
  }
}

/**
 * Lifts one D1 call into an Effect with a traced, typed failure.
 */
function runDatabaseCall<A>(
  operation: string,
  execute: () => PromiseLike<A>,
): Effect.Effect<A, DatabaseError> {
  return Effect.tryPromise({
    try: () => Promise.resolve(execute()),
    catch: (cause) => new DatabaseError({ operation, cause: sanitizeDriverError(cause) }),
  }).pipe(
    Effect.withSpan(`Database.${operation}`, { attributes: { 'db.operation.name': operation } }),
  );
}

/**
 * Creates the Database service around an existing Effect SQL client.
 */
export function makeDatabase(client: DatabaseClient, binding: D1Database): Database['Service'] {
  return Database.of({
    client,
    query: (operation, query) =>
      Effect.suspend(() => query(client)).pipe(
        Effect.mapError(
          (cause) =>
            new DatabaseError({
              operation,
              cause: Schema.isSchemaError(cause)
                ? new TypeError('Invalid database result')
                : sanitizeDriverError(isSqlError(cause) ? cause.reason.cause : cause),
            }),
        ),
        Effect.withSpan(`Database.${operation}`, {
          attributes: { 'db.operation.name': operation },
        }),
      ),
    d1: (operation, statement) => runDatabaseCall(operation, () => statement(binding)),
  });
}

/**
 * Whether a database failure is a D1 unique or primary key violation.
 *
 * D1 reports constraint details at different levels of the cause chain depending on whether
 * Miniflare or the deployed runtime raised them.
 */
export function isUniqueConstraintViolation(error: DatabaseError): boolean {
  return causeChain(error.cause).some((cause) => {
    const message = cause.message.toLowerCase();
    return (
      message.includes('unique constraint') ||
      message.includes('primarykey') ||
      message.includes('primary key') ||
      (message.includes('d1_error') && message.includes('unique'))
    );
  });
}

/**
 * Walks nested JavaScript error causes from D1 and Effect SQL.
 */
function causeChain(error: unknown): Array<Error> {
  const causes: Array<Error> = [];
  let current = error;
  while (current instanceof Error) {
    causes.push(current);
    current = current.cause;
  }

  return causes;
}

import { describe, expect, it } from '@effect/vitest';
import { Cause, Effect, Exit, Tracer } from 'effect';
import { SqlError, UnknownError } from 'effect/sql/SqlError';

import { DatabaseError, isUniqueConstraintViolation, makeDatabase } from './d1.ts';
import { testClient } from './test/client.ts';

/**
 * Throws when a stub D1Database method is unexpectedly invoked.
 */
function unsupportedStubD1(): never {
  throw new Error('stub D1Database should not be called');
}

/**
 * Builds a Database service over an inert D1 stub for error-handling tests.
 */
function makeStubDatabase() {
  const legacyDump = { dump: unsupportedStubD1 };
  const binding: D1Database = {
    prepare: unsupportedStubD1,
    batch: unsupportedStubD1,
    exec: unsupportedStubD1,
    withSession: unsupportedStubD1,
    ...legacyDump,
  };
  return makeDatabase(testClient(binding), binding);
}

/**
 * A Effect SQL query error as the D1 driver raises it: the SQL, the bound parameters (here a
 * credential URL) and the D1 error beneath.
 */
function driverFailure() {
  const d1 = new Error(
    'D1_ERROR: UNIQUE constraint failed: npm_upstream_registries.id: SQLITE_CONSTRAINT',
  );
  return new Error(
    'Failed query: insert into "npm_upstream_registries" ("id", "url") values (?, ?)\nparams: private,https://build:secret@registry.example.com/',
    { cause: d1 },
  );
}

describe('DatabaseError', () => {
  it.effect('keeps bound parameters out of the error, its cause chain and its rendering', () =>
    Effect.gen(function* () {
      const database = makeStubDatabase();
      const error = yield* Effect.flip(
        database.query('npmPassthrough.updateBatch', () =>
          Effect.fail(new SqlError({ reason: new UnknownError({ cause: driverFailure() }) })),
        ),
      );
      expect(error).toBeInstanceOf(DatabaseError);
      expect(error.message).toBe(
        'Database operation npmPassthrough.updateBatch failed: D1_ERROR: UNIQUE constraint failed: npm_upstream_registries.id: SQLITE_CONSTRAINT',
      );
      expect(error.cause).toBeInstanceOf(Error);
      if (!(error.cause instanceof Error)) {
        expect.unreachable('expected Error cause');
      }

      expect(error.cause.message).toBe(
        'Failed query: insert into "npm_upstream_registries" ("id", "url") values (?, ?)',
      );
      const rendered = [
        Cause.pretty(Cause.fail(error)),
        String(error),
        error.stack,
        error.cause.stack,
      ].join('\n');
      expect(rendered).not.toContain('secret');
      expect(rendered).not.toContain('params');
      expect(rendered).toContain('UNIQUE constraint failed');
      expect(Object.values(error.cause)).not.toContainEqual(expect.arrayContaining(['private']));
      // Constraint classification still sees the D1 error.
      expect(isUniqueConstraintViolation(error)).toBe(true);
    }),
  );

  it.effect('keeps a driver error without parameters as it is', () =>
    Effect.gen(function* () {
      const database = makeStubDatabase();
      const driver = Object.assign(new Error('D1_ERROR: database is locked'), {
        code: 'SQLITE_BUSY',
      });
      const error = yield* Effect.flip(database.d1('users.update', () => Promise.reject(driver)));
      expect(error.cause).toBe(driver);
      expect(error.message).toBe(
        'Database operation users.update failed: D1_ERROR: database is locked',
      );
    }),
  );

  it.effect('drops a params field and sanitizes a string rejection', () =>
    Effect.gen(function* () {
      const database = makeStubDatabase();
      const reject = (cause: unknown) =>
        Effect.flip(database.d1('users.update', () => Promise.reject(cause)));
      const withField = yield* reject(
        Object.assign(new TypeError('D1_ERROR: database is locked'), { params: ['secret'] }),
      );
      expect(withField.cause).toBeInstanceOf(TypeError);
      expect(withField.cause).not.toHaveProperty('params');
      expect(withField.message).toBe(
        'Database operation users.update failed: D1_ERROR: database is locked',
      );

      const text = yield* reject('Failed query: select ?\nparams: secret');
      expect(text.cause).toBe('Failed query: select ?');
    }),
  );

  it.effect('records the operation and no bound parameter on the span', () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const database = makeStubDatabase();
      yield* Effect.exit(
        Effect.withTracer(
          database.query('npmPassthrough.updateBatch', () =>
            Effect.fail(new SqlError({ reason: new UnknownError({ cause: driverFailure() }) })),
          ),
          tracer,
        ),
      );

      const span = spans.find(
        (candidate) => candidate.name === 'Database.npmPassthrough.updateBatch',
      );
      expect(span?.attributes.get('db.operation.name')).toBe('npmPassthrough.updateBatch');
      expect(span?.status._tag).toBe('Ended');
      const exit = span?.status._tag === 'Ended' ? span.status.exit : undefined;
      expect(exit !== undefined && Exit.isFailure(exit)).toBe(true);
      const recorded = exit !== undefined && Exit.isFailure(exit) ? Cause.pretty(exit.cause) : '';
      expect(recorded).toContain('Database operation npmPassthrough.updateBatch failed');
      expect(recorded).not.toContain('secret');
      expect(recorded).not.toContain('params');
    }),
  );
});

describe('Database', () => {
  it.effect('maps rejected queries to DatabaseError', () =>
    Effect.gen(function* () {
      const database = makeStubDatabase();
      const exit = yield* Effect.exit(
        database.query('broken', () =>
          Effect.fail(new SqlError({ reason: new UnknownError({ cause: 'locked' }) })),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : null;
      expect(error).toBeInstanceOf(DatabaseError);
      expect(error).toMatchObject({ operation: 'broken' });
    }),
  );
});

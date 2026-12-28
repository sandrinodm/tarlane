import type { TestWebRuntime } from '@/test/runtime.ts';

import { makeTestRuntime, makeTestRuntimeWithLayer, testLayer } from '@/test/runtime.ts';
import { it as effectIt } from '@effect/vitest';
import { DatabaseError } from '@tarlane/db/d1';
import { StorageError } from '@tarlane/storage';
import { Cause, Effect, Layer, Logger, Predicate, References, Schema } from 'effect';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { RegistryManagementFixture } from '../../test/test-utils.ts';

import { createRegistryManagementFixture } from '../../test/test-utils.ts';
import { decodeInput, routeHandler, runDashboard, toThrown } from './bridge.server.ts';
import { NotFound, Redirect, WebError } from './errors.server.ts';
import { CurrentRequest, ResponseHeaders } from './request.server.ts';

const runtimeMock = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock('./layer.server.ts', () => ({
  webRuntime: () => runtimeMock.current,
}));

/**
 * Matches the generic message an unexpected failure is reduced to.
 */
const genericMessage = /^Something went wrong\. Reference: [a-z0-9_]+$/iu;

type CapturedLogEntry = {
  readonly event: unknown;
  readonly reference: unknown;
  readonly operation: unknown;
  readonly errorName: unknown;
  readonly errorStack: unknown;
  readonly errorCauses: unknown;
  readonly serialized: string;
};

function asError(value: unknown): Error {
  if (Predicate.isError(value)) {
    return value;
  }

  throw new Error('Expected an Error value');
}

function captureLogs() {
  const logs: Array<CapturedLogEntry> = [];
  const capture = Logger.make<unknown, void>((options) => {
    const annotations = options.fiber.getRef(References.CurrentLogAnnotations);
    logs.push({
      event: annotations.event,
      reference: annotations.reference,
      operation: annotations.operation,
      errorName: annotations.errorName,
      errorStack: annotations.errorStack,
      errorCauses: annotations.errorCauses,
      serialized: JSON.stringify({ message: options.message, annotations }),
    });
  });
  return { logs, layer: Logger.layer([capture]) };
}

describe('toThrown', () => {
  it('turns a client-facing failure into a plain Error with the same message', () => {
    const thrown = toThrown(
      Cause.fail(
        new WebError({ reason: 'conflict', message: 'ada@example.com already has access.' }),
      ),
    );
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).toMatchObject({ message: 'ada@example.com already has access.' });
    expect(asError(thrown).name).toBe('Error');
  });

  it('turns a redirect failure into the router redirect', () => {
    const thrown = toThrown(Cause.fail(new Redirect({ to: '/login' })));
    expect(Schema.is(Redirect)(thrown)).toBe(true);
    expect(thrown).toMatchObject({ options: { to: '/login' } });
  });

  it('turns a not-found failure into the router not-found result', () => {
    expect(Schema.is(NotFound)(toThrown(Cause.fail(new NotFound())))).toBe(true);
  });

  it('hides a defect behind the generic message with the given reference', () => {
    const thrown = toThrown(Cause.die(new TypeError('unexpected shape')), 'ref_abc');
    expect(thrown).toBeInstanceOf(Error);
    expect(asError(thrown).message).toBe('Something went wrong. Reference: ref_abc');
  });

  it('does not expose the driver error of a failed database or storage call', () => {
    const driver = new Error('D1_ERROR: no such table: widgets (params: ada@example.com)');
    const storage = new Error('R2 unavailable');

    expect(
      asError(
        toThrown(Cause.die(new DatabaseError({ operation: 'widgets.list', cause: driver })), 'r1'),
      ).message,
    ).toBe('Something went wrong. Reference: r1');
    expect(
      asError(
        toThrown(Cause.die(new StorageError({ operation: 'get', key: 'k', cause: storage })), 'r2'),
      ).message,
    ).toBe('Something went wrong. Reference: r2');
  });

  it('treats a failure that is not client-facing like a defect', () => {
    expect(asError(toThrown(Cause.fail(new Error('not tagged')), 'r3')).message).toBe(
      'Something went wrong. Reference: r3',
    );
  });
});

describe('decodeInput', () => {
  const Input = Schema.Struct({
    name: Schema.String.check(Schema.isMinLength(1, { message: 'Name is required.' })),
    limit: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 200 })).pipe(
      Schema.withDecodingDefaultType(Effect.succeed(50)),
    ),
  });

  effectIt.effect('fills in defaults for missing keys', () =>
    Effect.gen(function* () {
      expect(yield* decodeInput(Input)({ name: 'widget' })).toEqual({ name: 'widget', limit: 50 });
    }),
  );

  effectIt.effect('ignores unknown keys by default', () =>
    Effect.gen(function* () {
      expect(yield* decodeInput(Input)({ name: 'widget', extra: true })).toEqual({
        name: 'widget',
        limit: 50,
      });
    }),
  );

  effectIt.effect('rejects unknown keys in strict mode', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        decodeInput(Input, { onExcessProperty: 'error' })({ name: 'widget', extra: true }),
      );
      expect(error).toBeInstanceOf(WebError);
      expect(error.reason).toBe('invalid_input');
      expect(error.message).toContain('Expected no excess property');
    }),
  );

  effectIt.effect('surfaces a custom check message as the client-facing message', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(decodeInput(Input)({ name: '' }));
      expect(error.clientFacing).toBe(true);
      expect(error.message).toContain('Name is required.');
    }),
  );

  effectIt.effect('rejects out-of-range numbers and non-objects', () =>
    Effect.gen(function* () {
      yield* Effect.flip(decodeInput(Input)({ name: 'widget', limit: 0 }));
      yield* Effect.flip(decodeInput(Input)('nope'));
      yield* Effect.flip(decodeInput(Input)(undefined));
    }),
  );
});

describe('runDashboard and routeHandler', () => {
  let fixture: RegistryManagementFixture;
  let runtime: TestWebRuntime;

  beforeEach(() => {
    fixture = createRegistryManagementFixture();
    runtime = makeTestRuntime({ db: fixture.db });
    runtimeMock.current = runtime;
  });

  afterAll(async () => {
    await runtime.dispose();
  });

  it('resolves with the value of a successful handler', async () => {
    await expect(runDashboard(Effect.succeed({ ok: true }))).resolves.toEqual({ ok: true });
  });

  it('rejects with an Error that carries the client-facing message', async () => {
    await expect(
      runDashboard(
        Effect.fail(new WebError({ reason: 'forbidden', message: 'You need maintainer access.' })),
      ),
    ).rejects.toThrow('You need maintainer access.');
  });

  it('rejects with the router redirect for an anonymous request', async () => {
    await expect(runDashboard(Effect.fail(new Redirect({ to: '/login' })))).rejects.toMatchObject({
      options: { to: '/login' },
    });
  });

  it('rejects a defect with the generic message and a reference, and logs the details under that reference', async () => {
    const driver = new Error(
      'Failed query: select * from users where email = ?\nparams: ada@example.com',
    );
    const { logs, layer } = captureLogs();
    runtimeMock.current = makeTestRuntimeWithLayer(
      Layer.mergeAll(testLayer({ db: fixture.db }), layer),
    );

    const error = asError(
      await runDashboard(
        Effect.die(new DatabaseError({ operation: 'users.byEmail', cause: driver })),
      ).catch((error_: unknown) => error_),
    );
    expect(error.message).toMatch(genericMessage);
    expect(error.message).not.toContain('ada@example.com');
    const reference = error.message.split('Reference: ')[1];
    const entry = logs.find((log) => log.event === 'server_fn.failed');
    expect(entry).toMatchObject({
      reference,
      operation: 'users.byEmail',
      errorName: 'Error',
    });
    expect(entry?.serialized).not.toContain('ada@example.com');
    // The wrapper's stack is logged with its message line replaced; the driver
    // error keeps only its name.
    const stack = String(entry?.errorStack);
    expect(stack.split('\n')[0]).toBe('DatabaseError: DatabaseError failed');
    expect(stack).toMatch(/\n\s+at /u);
    expect(entry?.errorCauses).toEqual([{ name: 'Error', code: null, message: null }]);
    expect(entry?.serialized).not.toContain('select * from users');
    expect(entry?.serialized).not.toContain('params');
  });

  it('logs the stack and a sanitized, depth-bounded cause chain of a defect', async () => {
    const { logs, layer } = captureLogs();
    runtimeMock.current = makeTestRuntimeWithLayer(
      Layer.mergeAll(testLayer({ db: fixture.db }), layer),
    );
    const deepest = new Error('level 4', { cause: new Error('level 5') });
    const defect = new TypeError("Cannot read properties of undefined (reading 'id')", {
      cause: new Error('loading the member failed', {
        cause: new DatabaseError({
          operation: 'users.update',
          cause: new Error('wrapped', { cause: deepest }),
        }),
      }),
    });
    const error = asError(
      await runDashboard(Effect.die(defect)).catch((error_: unknown) => error_),
    );

    const entry = logs.find((log) => log.event === 'server_fn.failed');
    expect(entry?.reference).toBe(error.message.split('Reference: ')[1]);
    const stack = String(entry?.errorStack);
    expect(stack.split('\n')[0]).toBe(
      "TypeError: Cannot read properties of undefined (reading 'id')",
    );
    expect(stack).toMatch(/\n\s+at .*bridge\.server\.spec\.ts/u);
    // Three levels below the defect; from the failed database call down, names only.
    expect(entry?.errorCauses).toEqual([
      { name: 'Error', code: null, message: 'loading the member failed' },
      { name: 'DatabaseError', code: null, message: null },
      { name: 'Error', code: null, message: null },
    ]);
    expect(entry?.serialized).not.toContain('level 4');
  });

  it('never logs the query or parameters of a database error anywhere in the cause chain', async () => {
    const { logs, layer } = captureLogs();
    runtimeMock.current = makeTestRuntimeWithLayer(
      Layer.mergeAll(testLayer({ db: fixture.db }), layer),
    );
    const query = Object.assign(
      new Error('Failed query: select * from users where email = ?\nparams: ada@example.com'),
      {
        name: 'SqlError',
        query: 'select * from users where email = ?',
        params: ['ada@example.com'],
        cause: Object.assign(new Error('D1_ERROR: no such column: ada@example.com'), {
          code: 'SQLITE_ERROR',
        }),
      },
    );
    await runDashboard(Effect.die(new Error('outer', { cause: query }))).catch(() => undefined);

    const entry = logs.find((log) => log.event === 'server_fn.failed');
    expect(entry?.errorStack).toMatch(/\n\s+at /u);
    expect(entry?.serialized).not.toContain('ada@example.com');
    expect(entry?.serialized).not.toContain('select * from users');
  });

  it('gives each unexpected failure its own reference', async () => {
    const first = asError(
      await runDashboard(Effect.die(new Error('a'))).catch((error: unknown) => error),
    );
    const second = asError(
      await runDashboard(Effect.die(new Error('a'))).catch((error: unknown) => error),
    );

    expect(first.message).toMatch(genericMessage);
    expect(second.message).not.toBe(first.message);
  });

  it('keeps redirects and not-found results unchanged', async () => {
    await expect(runDashboard(Effect.fail(new NotFound()))).rejects.toSatisfy(Schema.is(NotFound));
  });

  it('lets a handler touch response headers through the services', async () => {
    await expect(
      runDashboard(ResponseHeaders.use((headers) => headers.set('cache-control', 'no-store'))),
    ).resolves.toBeUndefined();
  });

  it('serves the route request as the current request', async () => {
    const response = await routeHandler(
      new Request('https://app.example.com/api/auth/logout', { method: 'POST' }),
      CurrentRequest.use((current) => current.path).pipe(Effect.map((path) => new Response(path))),
    );
    await expect(response.text()).resolves.toBe('/api/auth/logout');
  });

  it('answers 500 with only the generic message and a reference for a defect in a route handler', async () => {
    const response = await routeHandler(
      new Request('https://app.example.com/x'),
      Effect.die(
        new DatabaseError({
          operation: 'x.y',
          cause: new Error('Failed query: params: secret@example.com'),
        }),
      ),
    );
    expect(response.status).toBe(500);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const text = await response.text();
    expect(text).toMatch(genericMessage);
    expect(text).not.toContain('secret@example.com');
  });
});

import { describe, expect, it } from '@effect/vitest';
import { Console, Effect, Schema } from 'effect';
import { TestConsole } from 'effect/testing';

import { workerLogger } from './index.ts';

const decodeLine = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

/**
 * Exercise the actual JSON formatter and stream routing without changing the global console.
 */
const capture = Effect.fnUntraced(function* (effect: Effect.Effect<void>, level?: string) {
  const sink = yield* TestConsole.make;
  yield* effect.pipe(
    Effect.provide(workerLogger('@tarlane/npm-registry', level)),
    Effect.provideService(Console.Console, sink),
  );
  return {
    stdout: (yield* sink.logLines).map((value) => decodeLine(value)),
    stderr: (yield* sink.errorLines).map((value) => decodeLine(value)),
  };
});

describe('workerLogger', () => {
  it.effect('includes service, span and event in one JSON line', () =>
    Effect.gen(function* () {
      const { stdout, stderr } = yield* capture(
        Effect.logInfo('request completed').pipe(
          Effect.annotateLogs({ event: 'request.completed', requestId: 'req_123' }),
          Effect.withSpan('registry.request'),
        ),
      );
      expect(stderr).toEqual([]);
      expect(stdout).toMatchObject([
        {
          level: 'INFO',
          message: 'request completed',
          service: '@tarlane/npm-registry',
          annotations: { event: 'request.completed', requestId: 'req_123' },
          traceId: expect.any(String),
          spanId: expect.any(String),
        },
      ]);
    }),
  );

  it.effect('routes warnings and errors to stderr only', () =>
    Effect.gen(function* () {
      const { stdout, stderr } = yield* capture(
        Effect.gen(function* () {
          yield* Effect.logWarning('retrying').pipe(
            Effect.annotateLogs({ event: 'request.retry' }),
          );
          yield* Effect.logError('failed').pipe(Effect.annotateLogs({ event: 'request.failed' }));
        }),
      );
      expect(stdout).toEqual([]);
      expect(stderr).toMatchObject([{ level: 'WARN' }, { level: 'ERROR' }]);
    }),
  );

  it.effect('applies each Worker binding independently and defaults to info', () =>
    Effect.gen(function* () {
      const debug = Effect.logDebug('detail').pipe(Effect.annotateLogs({ event: 'request.debug' }));
      expect((yield* capture(debug)).stdout).toEqual([]);
      expect((yield* capture(debug, 'debug')).stdout).toMatchObject([{ level: 'DEBUG' }]);
      expect((yield* capture(debug, 'invalid')).stdout).toEqual([]);
      expect(
        (yield* capture(
          Effect.logError('failure').pipe(Effect.annotateLogs({ event: 'request.failed' })),
          'none',
        )).stderr,
      ).toEqual([]);
    }),
  );
});

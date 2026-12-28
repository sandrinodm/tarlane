import { it as effectIt } from '@effect/vitest';
import { Effect, Exit, Logger, References, Schema } from 'effect';
import { describe, expect } from 'vite-plus/test';

import { genericWorkloadFailure, parseWorkloadInput, WorkloadError } from './workloads.service.ts';

const Input = Schema.Struct({
  name: Schema.Trim.check(Schema.isMinLength(1, { message: 'Name is required.' })),
  ttl: Schema.Number.check(
    Schema.isInt({ message: 'whole seconds' }),
    Schema.isBetween({ minimum: 300, maximum: 3600 }, { message: 'between 5 and 60 minutes' }),
  ),
});

const formatWorkloadInputError = (input: unknown) =>
  parseWorkloadInput(Input)(input).pipe(
    Effect.flip,
    Effect.map((error) => [error._tag, error.reason, error.message]),
  );

describe('parseWorkloadInput', () => {
  effectIt.effect('returns the decoded value', () =>
    Effect.gen(function* () {
      expect(yield* parseWorkloadInput(Input)({ name: ' Web ', ttl: 600, extra: true })).toEqual({
        name: 'Web',
        ttl: 600,
      });
    }),
  );

  effectIt.effect('fails with the message of the first issue, without the path', () =>
    Effect.gen(function* () {
      expect(yield* formatWorkloadInputError({ name: '  ', ttl: 600 })).toEqual([
        'WorkloadError',
        'invalid_input',
        'Name is required.',
      ]);
      expect((yield* formatWorkloadInputError({ name: 'x', ttl: 1.5 }))[2]).toBe('whole seconds');
      expect((yield* formatWorkloadInputError({ name: 'x', ttl: 299 }))[2]).toBe(
        'between 5 and 60 minutes',
      );
      expect((yield* formatWorkloadInputError({ name: 'x' }))[2]).toBe('Missing key');
      expect((yield* formatWorkloadInputError(null))[2]).toBe('Expected object');
    }),
  );
});

describe('genericWorkloadFailure', () => {
  effectIt.effect('logs the event with the cause and fails with the generic text', () =>
    Effect.gen(function* () {
      const entries: Array<{ message: unknown; annotations: unknown; failed: boolean }> = [];
      const logger = Logger.make<unknown, void>(({ message, fiber, cause }) => {
        entries.push({
          message,
          annotations: { ...fiber.getRef(References.CurrentLogAnnotations) },
          failed: cause.reasons.length > 0,
        });
      });
      const exit = yield* genericWorkloadFailure(
        'workload.test_failed',
        'Try again.',
        new Error('driver text'),
      ).pipe(Effect.provide(Logger.layer([logger])), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(entries).toEqual([
        { message: ['Try again.'], annotations: { event: 'workload.test_failed' }, failed: true },
      ]);
      const error = yield* genericWorkloadFailure('workload.test_failed', 'Try again.', 'x').pipe(
        Effect.provide(Logger.layer([])),
        Effect.flip,
      );
      expect(error).toBeInstanceOf(WorkloadError);
      expect(error.message).toBe('Try again.');
    }),
  );
});

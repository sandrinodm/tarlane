import type { Cause } from 'effect';

import { describe, expect, it } from '@effect/vitest';
import { Effect, Exit, Logger, References, Schema } from 'effect';

import { cronTask, maintenanceStep } from './maintenance.ts';

/**
 * A failure of a scheduled task in the specs.
 */
class TaskFailure extends Schema.TaggedError<TaskFailure>()('TaskFailure', {
  message: Schema.String,
}) {}

type Entry = {
  readonly level: string;
  readonly message: unknown;
  readonly cause: Cause.Cause<unknown>;
  readonly annotations: { readonly event?: unknown; readonly step?: unknown };
};

/**
 * Builds a logger that appends every line, with its annotations, to `logged`.
 */
function capture(logged: Array<Entry>) {
  return Logger.layer([
    Logger.make<unknown, void>(({ message, logLevel, cause, fiber }) => {
      logged.push({
        level: logLevel,
        message,
        cause,
        annotations: { ...fiber.getRef(References.CurrentLogAnnotations) },
      });
    }),
  ]);
}

describe('cronTask', () => {
  it.effect('resolves to void and logs the given event when the task fails', () =>
    Effect.gen(function* () {
      const logged: Array<Entry> = [];
      const result = yield* cronTask(
        'test.cron.failed',
        Effect.fail(new TaskFailure({ message: 'boom' })),
      ).pipe(Effect.provide(capture(logged)));
      expect(result).toBeUndefined();
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatchObject({
        level: 'Error',
        annotations: { event: 'test.cron.failed' },
      });
      expect(logged[0]?.message).toEqual(['scheduled task failed']);
    }),
  );

  it.effect('lets later tasks run after a failure or defect', () =>
    Effect.gen(function* () {
      const ran: Array<string> = [];

      yield* Effect.all(
        [
          cronTask('first', Effect.die(new Error('defect'))),
          cronTask('second', Effect.fail('boom')),
          cronTask(
            'third',
            Effect.sync(() => ran.push('third')),
          ),
        ],
        { concurrency: 1, discard: true },
      ).pipe(Effect.provide(Logger.layer([])));

      expect(ran).toEqual(['third']);
    }),
  );

  it.effect('passes interruption through without logging or starting the next task', () =>
    Effect.gen(function* () {
      const logged: Array<Entry> = [];
      const ran: Array<string> = [];
      const exit = yield* Effect.all(
        [
          cronTask('first', Effect.interrupt),
          cronTask(
            'second',
            Effect.sync(() => ran.push('second')),
          ),
        ],
        { concurrency: 1, discard: true },
      ).pipe(Effect.provide(capture(logged)), Effect.exit);
      expect(Exit.hasInterrupts(exit)).toBe(true);
      expect(ran).toEqual([]);
      expect(logged).toEqual([]);
    }),
  );
});

/**
 * A failed maintenance step in the specs.
 */
class StepFailure extends Schema.TaggedError<StepFailure>()('StepFailure', {
  message: Schema.String,
}) {}

describe('maintenanceStep', () => {
  it.effect('turns a failed step into its fallback and records the step name', () =>
    Effect.gen(function* () {
      const failedSteps: Array<string> = [];
      const logged: Array<Entry> = [];
      const results = yield* Effect.all(
        [
          maintenanceStep(
            'broken',
            Effect.fail(new StepFailure({ message: 'd1 unavailable' })),
            0,
            failedSteps,
          ),
          maintenanceStep('defect', Effect.die(new Error('bug')), 0, failedSteps),
          maintenanceStep('healthy', Effect.succeed(3), 0, failedSteps),
        ],
        { concurrency: 1 },
      ).pipe(Effect.provide(capture(logged)));
      expect(results).toEqual([0, 0, 3]);
      expect(failedSteps).toEqual(['broken', 'defect']);
      expect(logged).toMatchObject(
        ['broken', 'defect'].map((step) => ({
          level: 'Error',
          message: ['maintenance step failed'],
          annotations: { event: 'maintenance.step.failed', step },
        })),
      );
    }),
  );

  it.effect('passes interruption through instead of recording a failed step', () =>
    Effect.gen(function* () {
      const failedSteps: Array<string> = [];
      const exit = yield* Effect.exit(maintenanceStep('stopped', Effect.interrupt, 0, failedSteps));
      expect(Exit.hasInterrupts(exit)).toBe(true);
      expect(failedSteps).toEqual([]);
    }),
  );
});

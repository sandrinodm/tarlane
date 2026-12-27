import { Cause, Effect } from 'effect';

/**
 * Runs one step of a scheduled maintenance job so a failure cannot stop the steps after it: the
 * failure is logged with the step name and the step reports `fallback`, and the step name is added
 * to `failedSteps`. Interruption (the Worker shutting the job down) is passed through.
 */
export function maintenanceStep<A, E, R>(
  step: string,
  effect: Effect.Effect<A, E, R>,
  fallback: A,
  failedSteps: Array<string>,
): Effect.Effect<A, never, R> {
  return effect.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logError('maintenance step failed', cause).pipe(
            Effect.annotateLogs({ event: 'maintenance.step.failed', step }),
            Effect.andThen(
              Effect.sync(() => {
                failedSteps.push(step);
                return fallback;
              }),
            ),
          ),
    ),
  );
}

/**
 * Runs one cron task, logging any failure or defect so later tasks still run. The task reports
 * `void`; the failure is logged under `event`. Interruption is passed through, so it stops the job
 * instead of starting the next task.
 */
export function cronTask<A, E, R>(
  event: string,
  task: Effect.Effect<A, E, R>,
): Effect.Effect<void, never, R> {
  return task.pipe(
    Effect.asVoid,
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logError('scheduled task failed', cause).pipe(Effect.annotateLogs({ event })),
    ),
  );
}

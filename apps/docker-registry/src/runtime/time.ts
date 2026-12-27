import { Clock, Effect } from 'effect';

/**
 * Milliseconds in one second, to convert the Clock's millisecond time to seconds.
 */
const MILLIS_PER_SECOND = 1000;

/**
 * Current time as whole Unix seconds, the unit every `expires_at`, `created_at` and similar column
 * in the registry schema uses.
 *
 * Reads the Effect `Clock`, so tests can control it with `TestClock`.
 */
export const nowSeconds: Effect.Effect<number> = Effect.map(Clock.currentTimeMillis, (millis) =>
  Math.floor(millis / MILLIS_PER_SECOND),
);

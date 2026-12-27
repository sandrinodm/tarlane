import { Clock, Effect } from 'effect';

/**
 * Milliseconds in one second.
 */
const MILLIS_PER_SECOND = 1000;

/**
 * Current time in milliseconds since the Unix epoch, read from the Effect `Clock`, so tests can
 * control it with `TestClock`.
 */
export const nowMillis: Effect.Effect<number> = Clock.currentTimeMillis;

/**
 * Current time as whole Unix seconds, the unit every `created_at`, `expires_at` and similar column
 * in the registry schema uses.
 */
export const unixSeconds: Effect.Effect<number> = Effect.map(Clock.currentTimeMillis, (millis) =>
  Math.floor(millis / MILLIS_PER_SECOND),
);

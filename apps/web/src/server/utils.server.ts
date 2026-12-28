import { Clock, Effect } from 'effect';

/**
 * Checks whether an unknown value is a non-empty string.
 */
export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Milliseconds in one second, for converting clock readings to Unix seconds.
 */
const MS_PER_SECOND = 1000;

/**
 * Current Unix timestamp in seconds, read from the Effect clock so specs can pin it with
 * `TestClock` and the live clock follows `Date.now()`.
 */
export const nowSeconds: Effect.Effect<number> = Effect.map(Clock.currentTimeMillis, (millis) =>
  Math.floor(millis / MS_PER_SECOND),
);

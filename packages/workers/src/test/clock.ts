import { Clock, Effect, Layer } from 'effect';

/**
 * Clock fixed at `at`, for tests that need a known "now".
 *
 * `Effect.sleep` resolves immediately and the clock never advances. With `@effect/vitest`,
 * `it.effect` already installs `TestClock`, which can also be moved forward; use this layer with
 * `it.live` or in specs that do not use `@effect/vitest`.
 */
export function layerFixedClock(at: Date | number): Layer.Layer<never> {
  const millis = typeof at === 'number' ? at : at.getTime();
  const nanos = BigInt(millis) * 1_000_000n;
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => millis,
    currentTimeMillis: Effect.succeed(millis),
    currentTimeNanosUnsafe: () => nanos,
    currentTimeNanos: Effect.succeed(nanos),
    monotonicTimeNanosUnsafe: () => nanos,
    monotonicTimeNanos: Effect.succeed(nanos),
    sleep: () => Effect.void,
  };
  return Layer.succeed(Clock.Clock, clock);
}

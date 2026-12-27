import { describe, expect, it } from '@effect/vitest';
import { Clock, DateTime, Effect } from 'effect';

import { layerFixedClock } from './clock.ts';

describe('layerFixedClock', () => {
  it.effect('fixes Clock.currentTimeMillis and DateTime.now at the given instant', () => {
    const at = new Date('2026-03-04T05:06:07.000Z');
    return Effect.gen(function* () {
      const millis = yield* Clock.currentTimeMillis;
      yield* Effect.sleep('1 hour');
      const now = yield* DateTime.now;
      expect({ millis, later: DateTime.toEpochMillis(now) }).toEqual({
        millis: at.getTime(),
        later: at.getTime(),
      });
    }).pipe(Effect.provide(layerFixedClock(at)));
  });

  it.effect('accepts epoch milliseconds', () =>
    Effect.gen(function* () {
      expect(yield* Clock.currentTimeMillis).toBe(1234);
    }).pipe(Effect.provide(layerFixedClock(1234))),
  );
});

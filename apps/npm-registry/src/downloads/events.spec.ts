import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';

import { DownloadEvents } from './events.ts';

describe('download events', () => {
  it.effect('does not fail the download when the analytics write throws', () =>
    Effect.gen(function* () {
      const dataset = {
        writeDataPoint: () => {
          throw new Error('analytics unavailable');
        },
      } as AnalyticsEngineDataset;
      const program = Effect.gen(function* () {
        const events = yield* DownloadEvents;
        yield* events.record({
          packageName: 'left-pad',
          reference: '1.3.0',
          source: 'local',
          tokenId: null,
          bytes: 1,
        });
        return 'served';
      }).pipe(Effect.provide(DownloadEvents.layer(dataset)));
      expect(yield* program).toBe('served');
    }),
  );

  it.effect('writes one data point per download', () =>
    Effect.gen(function* () {
      const points: Array<AnalyticsEngineDataPoint> = [];
      const dataset = {
        writeDataPoint: (point?: AnalyticsEngineDataPoint) => points.push(point ?? {}),
      };
      yield* Effect.gen(function* () {
        const events = yield* DownloadEvents;
        yield* events.record({
          packageName: 'left-pad',
          reference: '1.3.0',
          source: 'upstream',
          tokenId: 't',
          bytes: 9,
        });
      }).pipe(Effect.provide(DownloadEvents.layer(dataset as AnalyticsEngineDataset)));

      expect(points).toEqual([
        { indexes: ['left-pad'], blobs: ['left-pad', '1.3.0', 'upstream', 't'], doubles: [1, 9] },
      ]);
    }),
  );
});

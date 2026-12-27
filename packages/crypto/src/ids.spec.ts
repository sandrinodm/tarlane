import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';

import { Ids } from './ids.ts';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('Ids.layer', () => {
  it.effect('generates v4 uuids that differ between calls', () =>
    Effect.gen(function* () {
      const ids = yield* Ids;
      const first = yield* ids.uuid;
      const second = yield* ids.uuid;

      expect(first).toMatch(UUID_V4);
      expect(second).toMatch(UUID_V4);
      expect(first).not.toBe(second);
    }).pipe(Effect.provide(Ids.layer)),
  );

  it.effect('returns the requested number of random bytes', () =>
    Effect.gen(function* () {
      const bytes = yield* Ids.use((ids) => ids.randomBytes(16));
      expect(bytes).toBeInstanceOf(Uint8Array);
      expect(bytes).toHaveLength(16);
    }).pipe(Effect.provide(Ids.layer)),
  );

  it.effect('fills requests larger than the Web Crypto per-call quota', () =>
    Effect.gen(function* () {
      const bytes = yield* Ids.use((ids) => ids.randomBytes(65_536 * 2 + 7));
      expect(bytes).toHaveLength(65_536 * 2 + 7);
      // Each chunk is filled: a 64 KiB run of zeros from a skipped chunk is not plausible.
      expect(bytes.subarray(65_536).some((byte) => byte !== 0)).toBe(true);
      expect(bytes.subarray(65_536 * 2).some((byte) => byte !== 0)).toBe(true);
    }).pipe(Effect.provide(Ids.layer)),
  );
});

describe('Ids.layerTest', () => {
  const firstThree = Effect.gen(function* () {
    const ids = yield* Ids;
    return [yield* ids.uuid, yield* ids.uuid, yield* ids.uuid];
  });

  it.effect('counts up from a fixed pattern', () =>
    Effect.gen(function* () {
      const uuids = yield* firstThree.pipe(Effect.provide(Ids.layerTest));
      expect(uuids).toEqual([
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
        '00000000-0000-4000-8000-000000000003',
      ]);
      expect(uuids.every((uuid) => UUID_V4.test(uuid))).toBe(true);
    }),
  );

  it.effect('starts over when the layer is rebuilt', () =>
    Effect.gen(function* () {
      const first = yield* firstThree.pipe(Effect.provide(Ids.layerTest));
      const second = yield* firstThree.pipe(Effect.provide(Ids.layerTest));
      expect(second).toEqual(first);
    }),
  );

  it.effect('fills random bytes with the low byte of the shared counter', () =>
    Effect.gen(function* () {
      const ids = yield* Ids;
      yield* ids.uuid;
      const bytes = yield* ids.randomBytes(4);
      expect(bytes).toEqual(new Uint8Array([2, 2, 2, 2]));
    }).pipe(Effect.provide(Ids.layerTest)),
  );
});

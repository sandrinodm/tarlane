import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';

import { DELETE_FALLBACK_CONCURRENCY, makeObjectStorage, StorageError } from './storage.ts';

/**
 * Throws when an unoverridden stub R2Bucket method is unexpectedly invoked.
 */
function unsupportedStubBucket(): never {
  throw new Error('stub R2Bucket method should not be called');
}

/**
 * Builds a minimal R2Bucket stub overriding only the operations a test exercises.
 */
function makeStubBucket(overrides: Partial<R2Bucket>): R2Bucket {
  return {
    head: unsupportedStubBucket,
    get: unsupportedStubBucket,
    put: unsupportedStubBucket,
    createMultipartUpload: unsupportedStubBucket,
    resumeMultipartUpload: unsupportedStubBucket,
    delete: unsupportedStubBucket,
    list: unsupportedStubBucket,
    ...overrides,
  };
}

describe('ObjectStorage', () => {
  it.effect('maps rejected R2 calls to StorageError with the key', () =>
    Effect.gen(function* () {
      const storage = makeObjectStorage(
        makeStubBucket({
          get: () => Promise.reject(new Error('unavailable')),
        }),
      );
      const error = yield* Effect.flip(storage.get('blobs/sha256/abc'));
      expect(error).toBeInstanceOf(StorageError);
      expect(error).toMatchObject({ operation: 'get', key: 'blobs/sha256/abc' });
    }),
  );

  it.effect('ignores failures during quiet cleanup', () =>
    Effect.gen(function* () {
      const batchSizes: Array<number> = [];
      const deleted = new Set<string>();
      const storage = makeObjectStorage(
        makeStubBucket({
          delete: (keys: string | Array<string>) => {
            const list = typeof keys === 'string' ? [keys] : keys;
            batchSizes.push(Array.isArray(keys) ? keys.length : 0);
            if (list.includes('bad')) {
              return Promise.reject(new Error('nope'));
            }

            for (const key of list) {
              deleted.add(key);
            }

            return Promise.resolve();
          },
        }),
      );
      const keys = ['bad', ...Array.from({ length: 1500 }, (_, index) => `k${index}`)];
      yield* storage.deleteQuietly(keys);

      // The batch holding 'bad' is refused twice, then deleted key by key: only
      // 'bad' itself stays. The other batch goes out once.
      expect(deleted.size).toBe(1500);
      expect(deleted.has('bad')).toBe(false);
      expect(batchSizes.filter((size) => size > 0).toSorted((a, b) => a - b)).toEqual([
        501, 1000, 1000,
      ]);
      expect(batchSizes.filter((size) => size === 0)).toHaveLength(1000);
    }),
  );

  it.effect('retries a refused quiet delete batch once before deleting key by key', () =>
    Effect.gen(function* () {
      const calls: Array<string | Array<string>> = [];
      let failures = 1;
      const storage = makeObjectStorage(
        makeStubBucket({
          delete: (keys: string | Array<string>) => {
            calls.push(keys);
            if (failures > 0) {
              failures -= 1;
              return Promise.reject(new Error('transient'));
            }

            return Promise.resolve();
          },
        }),
      );
      const keys = Array.from({ length: 10 }, (_, index) => `k${index}`);
      yield* storage.deleteQuietly(keys);

      // One transient failure: the same batch again, no single-key calls.
      expect(calls).toEqual([keys, keys]);
    }),
  );

  it.live('deletes a twice-refused quiet batch key by key, a bounded number at a time', () =>
    Effect.gen(function* () {
      let active = 0;
      let peak = 0;
      const singles: Array<string> = [];
      let releaseGate: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const storage = makeObjectStorage(
        makeStubBucket({
          delete: async (keys: string | Array<string>) => {
            if (Array.isArray(keys)) {
              throw new Error('batch refused');
            }

            active += 1;
            peak = Math.max(peak, active);
            singles.push(keys);
            if (active >= 2) {
              releaseGate?.();
            }

            await gate;
            active -= 1;
          },
        }),
      );
      const keys = Array.from({ length: 40 }, (_, index) => `k${index}`);
      yield* storage.deleteQuietly(keys);

      expect(singles.toSorted()).toEqual(keys.toSorted());
      expect(peak).toBeLessThanOrEqual(DELETE_FALLBACK_CONCURRENCY);
      expect(peak).toBeGreaterThan(1);
    }),
  );

  it.live('deletes quietly in batches of at most 1000 keys, two calls at a time', () =>
    Effect.gen(function* () {
      let active = 0;
      let peak = 0;
      const sizes: Array<number> = [];
      let releaseGate: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const storage = makeObjectStorage(
        makeStubBucket({
          delete: async (keys: string | Array<string>) => {
            active += 1;
            peak = Math.max(peak, active);
            sizes.push(Array.isArray(keys) ? keys.length : 1);
            if (active >= 2) {
              releaseGate?.();
            }

            await gate;
            active -= 1;
          },
        }),
      );
      yield* storage.deleteQuietly(Array.from({ length: 5500 }, (_, index) => `k${index}`));

      expect(sizes.toSorted((a, b) => a - b)).toEqual([500, 1000, 1000, 1000, 1000, 1000]);
      expect(peak).toBe(2);
    }),
  );

  it.effect('labels a failed single or short delete with its keys', () =>
    Effect.gen(function* () {
      const storage = makeObjectStorage(
        makeStubBucket({
          delete: () => Promise.reject(new Error('nope')),
        }),
      );
      expect(yield* Effect.flip(storage.delete('a'))).toMatchObject({
        operation: 'delete',
        key: 'a',
      });
      expect(yield* Effect.flip(storage.delete(['a', 'b', 'c']))).toMatchObject({
        operation: 'delete',
        key: 'a,b,c',
      });
    }),
  );

  it.effect(
    'labels a failed batched delete with a count and the first keys, not with every key',
    () =>
      Effect.gen(function* () {
        const storage = makeObjectStorage(
          makeStubBucket({
            delete: () => Promise.reject(new Error('nope')),
          }),
        );
        const keys = Array.from(
          { length: 1000 },
          (_, index) => `uploads/${'x'.repeat(100)}/${index}`,
        );
        const error = yield* Effect.flip(storage.delete(keys));
        expect(error).toBeInstanceOf(StorageError);
        expect(error.key).toBe(`1000 keys: ${keys.slice(0, 3).join(',')},...`);
        expect(error.key.length).toBeLessThan(500);
        expect(error.key).not.toContain(keys[3]!);
      }),
  );
});

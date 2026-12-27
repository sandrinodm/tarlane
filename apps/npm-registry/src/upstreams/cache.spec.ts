import { describe, expect, it } from '@effect/vitest';
import { Ids } from '@tarlane/crypto';
import { makeObjectStorage, ObjectStorage, StorageError } from '@tarlane/storage';
import { bucketForInterruptedWrites } from '@tarlane/storage/test';
import { BackgroundWork } from '@tarlane/workers';
import { env } from 'cloudflare:workers';
import { Duration, Effect, Logger, References } from 'effect';
import { afterEach, vi } from 'vitest';

import {
  CacheCopyAbandoned,
  cacheTarballWhileStreaming,
  fanOutWithBoundedLag,
  readCachedTarball,
  recallUpstreamMetadata,
  upstreamMetadataCacheRequest,
  upstreamMetadataVariant,
  upstreamTarballCacheKey,
  writeCacheCopy,
} from './cache.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

const CHUNK_BYTES = 64 * 1024;
const CHUNK_COUNT = 64;
const DEADLINE_MS = 3000;

/**
 * Streams a body through the cache fill and resolves once the background fill settles, returning
 * the logged events and what the client received.
 */
function fillTarballCache(
  body: ReadableStream<Uint8Array>,
  length: number,
  verified: boolean,
  bucket: R2Bucket = env.BUCKET,
) {
  const key = upstreamTarballCacheKey('npmjs', `pkg-${crypto.randomUUID()}`, 'pkg-1.0.0.tgz');
  return Effect.gen(function* () {
    const pending: Array<Promise<unknown>> = [];
    const events: Array<unknown> = [];
    const logger = Logger.make<unknown, void>(({ fiber }) => {
      events.push(fiber.getRef(References.CurrentLogAnnotations).event);
    });
    const client = yield* cacheTarballWhileStreaming({
      key,
      body,
      contentLength: String(length),
      contentType: 'application/octet-stream',
      verify: () => Effect.succeed(verified),
    }).pipe(
      Effect.provideService(ObjectStorage, makeObjectStorage(bucket)),
      Effect.provideService(BackgroundWork, { waitUntil: (promise) => pending.push(promise) }),
      Effect.provide([Ids.layer, Logger.layer([logger])]),
    );
    const received = yield* Effect.promise(() => new Response(client).text().catch(() => null));
    yield* Effect.forEach(pending, (promise) => Effect.promise(() => promise), {
      // Pending holds at most one background fill promise.
      concurrency: 'unbounded',
    });
    const cached = yield* Effect.promise(() => bucket.head(key));
    return { events, received, cached };
  });
}

/**
 * Reads a stream until it ends or fails.
 */
function drainStream(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  const step = (): Promise<void> =>
    reader
      .read()
      .catch(() => ({ done: true, value: undefined }))
      .then((next) => (next.done ? undefined : step()));
  return step();
}

/**
 * Reads all remaining chunks from a reader into an array.
 */
function readRemainingChunks(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  chunks: Array<Uint8Array>,
): Promise<Array<Uint8Array>> {
  return reader.read().then((next) => {
    if (next.done) {
      return chunks;
    }

    chunks.push(next.value);
    return readRemainingChunks(reader, chunks);
  });
}

/**
 * A source of `count` chunks that records how many were pulled and whether it was cancelled.
 */
function countingSource(count: number, size: number) {
  const state = { pulled: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (state.pulled >= count) {
          controller.close();
          return;
        }

        state.pulled += 1;
        controller.enqueue(new Uint8Array(size).fill(1));
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { state, body };
}

/**
 * A body that hands out chunks only when asked, recording how many it gave out and whether the
 * consumer cancelled it.
 */
function countingCopyBody(options: { failAfter?: number } = {}) {
  const state = { pulled: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        state.pulled += 1;
        if (options.failAfter !== undefined && state.pulled > options.failAfter) {
          controller.error(new Error('upstream reset'));
          return;
        }

        controller.enqueue(new Uint8Array(CHUNK_BYTES));
        if (state.pulled >= CHUNK_COUNT) {
          controller.close();
        }
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { body, state };
}

/**
 * Runs the copy with the given storage inside an uninterruptible fiber, as the request fiber of an
 * `effect/http` handler is, and returns its typed failure, or `'hung'` when the deadline passes
 * first.
 */
function copyFailure(source: ReadableStream<Uint8Array>, put: ObjectStorage['Service']['put']) {
  const storage = ObjectStorage.of({ ...makeObjectStorage(env.BUCKET), put });
  return writeCacheCopy({
    source,
    key: 'npm-cache/test.fill-1',
    contentType: 'application/octet-stream',
    length: CHUNK_BYTES * CHUNK_COUNT,
  }).pipe(
    Effect.flip,
    Effect.provideService(ObjectStorage, storage),
    Effect.uninterruptible,
    Effect.timeoutOrElse({
      duration: Duration.millis(DEADLINE_MS),
      orElse: () => Effect.succeed('hung' as const),
    }),
  );
}

describe('upstream metadata cache', () => {
  it.live('treats a rejected cache lookup as a miss', () =>
    Effect.gen(function* () {
      vi.stubGlobal('caches', {
        default: { match: () => Promise.reject(new Error('cache unavailable')) },
      });

      const result = yield* recallUpstreamMetadata(
        upstreamMetadataCacheRequest('npmjs', 'full', 'left-pad'),
      );
      expect(result).toBeNull();
    }),
  );

  it.live('treats an unreadable cached body as a miss', () =>
    Effect.gen(function* () {
      const broken = new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error('stream reset'));
          },
        }),
      );
      vi.stubGlobal('caches', { default: { match: () => Promise.resolve(broken) } });

      const result = yield* recallUpstreamMetadata(
        upstreamMetadataCacheRequest('npmjs', 'full', 'left-pad'),
      );
      expect(result).toBeNull();
    }),
  );

  it.live('returns the remembered body', () =>
    Effect.gen(function* () {
      vi.stubGlobal('caches', {
        default: { match: () => Promise.resolve(new Response('{"name":"left-pad"}')) },
      });

      const result = yield* recallUpstreamMetadata(
        upstreamMetadataCacheRequest('npmjs', 'full', 'left-pad'),
      );
      expect(result).toBe('{"name":"left-pad"}');
    }),
  );
});

describe('upstream tarball cache fill', () => {
  it.live('stores a verified copy without logging', () =>
    Effect.gen(function* () {
      const bytes = new TextEncoder().encode('tarball');
      const result = yield* fillTarballCache(new Response(bytes).body!, bytes.byteLength, true);
      expect(result.received).toBe('tarball');
      expect(result.events).toEqual([]);
      expect(result.cached).not.toBeNull();
      expect(result.cached?.customMetadata).toEqual({ verified: '1' });
    }),
  );

  it.live('never exposes unverified bytes to concurrent readers while the fill is pending', () => {
    const key = upstreamTarballCacheKey('npmjs', `pkg-${crypto.randomUUID()}`, 'pkg-1.0.0.tgz');
    return Effect.gen(function* () {
      const bucket = env.BUCKET;
      const bytes = new TextEncoder().encode('tampered-bytes');
      const pending: Array<Promise<unknown>> = [];
      let release!: (verified: boolean) => void;
      const gate = new Promise<boolean>((resolve) => {
        release = resolve;
      });
      const storage = makeObjectStorage(bucket);
      const provide = <A, E>(effect: Effect.Effect<A, E, ObjectStorage | BackgroundWork | Ids>) =>
        effect.pipe(
          Effect.provideService(ObjectStorage, storage),
          Effect.provideService(BackgroundWork, { waitUntil: (promise) => pending.push(promise) }),
          Effect.provide(Ids.layer),
        );
      const client = yield* provide(
        cacheTarballWhileStreaming({
          key,
          body: new Response(bytes).body!,
          contentLength: String(bytes.byteLength),
          contentType: null,
          verify: () => Effect.promise(() => gate),
        }),
      );
      expect(yield* Effect.promise(() => new Response(client).text())).toBe('tampered-bytes');
      // Let the temporary write land, then read through the public path.
      yield* Effect.promise(() =>
        vi.waitFor(async () => {
          const temporary = await bucket.list({ prefix: `${key}.fill-` });
          expect(temporary.objects.length).toBe(1);
        }),
      );
      expect(yield* Effect.promise(() => bucket.head(key))).toBeNull();
      expect(
        yield* provide(
          readCachedTarball(key, new Request('https://registry.test/x.tgz'), 'npmjs', true),
        ),
      ).toBeNull();

      release(false);
      yield* Effect.forEach(pending, (promise) => Effect.promise(() => promise), {
        // Pending holds at most one background fill promise.
        concurrency: 'unbounded',
      });
      expect(yield* Effect.promise(() => bucket.head(key))).toBeNull();
      expect(
        (yield* Effect.promise(() => bucket.list({ prefix: `${key}.fill-` }))).objects,
      ).toEqual([]);
    });
  });

  it.live('does not serve cache objects that lack the verified flag', () => {
    const key = upstreamTarballCacheKey('npmjs', `pkg-${crypto.randomUUID()}`, 'pkg-1.0.0.tgz');
    return Effect.gen(function* () {
      const bucket = env.BUCKET;
      yield* Effect.promise(() => bucket.put(key, 'legacy'));
      const read = (target: string) =>
        readCachedTarball(target, new Request('https://registry.test/x.tgz'), 'npmjs', true).pipe(
          Effect.provideService(ObjectStorage, makeObjectStorage(bucket)),
        );
      expect(yield* read(key)).toBeNull();
      yield* Effect.promise(() => bucket.put(key, 'good', { customMetadata: { verified: '1' } }));
      const served = yield* read(key);
      expect(
        new TextDecoder().decode(yield* Effect.promise(async () => served?.arrayBuffer())),
      ).toBe('good');
    });
  });

  it.live('logs and discards a copy that fails verification', () =>
    Effect.gen(function* () {
      const bytes = new TextEncoder().encode('tampered');
      const result = yield* fillTarballCache(new Response(bytes).body!, bytes.byteLength, false);
      expect(result.received).toBe('tampered');
      expect(result.events).toEqual(['npm.upstream.cache_fill_failed']);
      expect(result.cached).toBeNull();
    }),
  );

  it.live('logs and discards a copy whose upstream body aborts mid-stream', () =>
    Effect.gen(function* () {
      const aborted = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('partial'));
          controller.error(new Error('upstream reset'));
        },
      });
      const result = yield* fillTarballCache(
        aborted,
        64,
        true,
        bucketForInterruptedWrites(env.BUCKET),
      );
      expect(result.received).toBeNull();
      expect(result.events).toEqual(['npm.upstream.cache_fill_failed']);
      expect(result.cached).toBeNull();
    }),
  );
});

describe('upstream tarball cache copy', () => {
  it.live('stops reading the body when the R2 put fails, even in an uninterruptible fiber', () =>
    Effect.gen(function* () {
      const { body, state } = countingCopyBody();
      // The write fails a little later, while the copy is already running.
      const failure = yield* copyFailure(body, (key) =>
        Effect.sleep(Duration.millis(20)).pipe(
          Effect.andThen(
            Effect.fail(
              new StorageError({ operation: 'put', key, cause: new Error('r2 unavailable') }),
            ),
          ),
        ),
      );
      expect(failure).toMatchObject({ _tag: 'StorageError', operation: 'put' });
      expect(state.cancelled).toBe(true);
      expect(state.pulled).toBeLessThan(CHUNK_COUNT);
    }),
  );

  it.live('stops the R2 put when the body fails mid-stream, even in an uninterruptible fiber', () =>
    Effect.gen(function* () {
      const { body } = countingCopyBody({ failAfter: 2 });
      // A put that reads the whole body and then waits for ever, like an R2
      // write that never gets its last byte.
      const failure = yield* copyFailure(body, (_key, value) =>
        Effect.promise(async () => {
          if (value instanceof ReadableStream) {
            await drainStream(value.getReader());
          }

          return new Promise<R2Object>(() => {
            // Intentionally never settles.
          });
        }),
      );
      expect(failure).toMatchObject({ _tag: 'StorageError', operation: 'cacheCopy' });
    }),
  );

  it.live('returns the digests of a copied body', () => {
    const key = `npm-cache/test.fill-${crypto.randomUUID()}`;
    return Effect.gen(function* () {
      const bytes = new TextEncoder().encode('tarball');
      const digests = yield* writeCacheCopy({
        source: new Response(bytes).body!,
        key,
        contentType: 'application/octet-stream',
        length: bytes.byteLength,
      }).pipe(Effect.provideService(ObjectStorage, makeObjectStorage(env.BUCKET)));

      const sha1 = new Uint8Array(
        yield* Effect.promise(() => crypto.subtle.digest('SHA-1', bytes)),
      );
      expect(digests.shasum).toBe(
        [...sha1].map((byte) => byte.toString(16).padStart(2, '0')).join(''),
      );
      expect(digests.integrity).toMatch(/^sha512-[A-Za-z0-9+/]+=*$/);
    });
  });
});

describe('upstream metadata variants', () => {
  it('keys aged documents by the release-age policy they were filtered under', () => {
    expect(upstreamMetadataVariant('full', 0)).toBe('full-raw');
    expect(upstreamMetadataVariant('install', 0)).toBe('install-raw');
    expect(upstreamMetadataVariant('full', 86_400)).toBe('full-aged-86400');
    expect(upstreamMetadataVariant('full', 604_800)).not.toBe(
      upstreamMetadataVariant('full', 86_400),
    );
  });
});

describe('bounded tarball fan-out', () => {
  it.each(['client', 'cache'] as const)(
    'bounds queued entries for one-byte fragments with a slow %s and copies reused source bytes',
    async (slow) => {
      const budget = 4096;
      const length = budget + 97;
      const expected = Uint8Array.from({ length }, (_, index) => index % 251);
      const shared = new Uint8Array(1);
      let pulled = 0;
      let empty = true;
      let reached!: () => void;
      const filled = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const body = new ReadableStream<Uint8Array>(
        {
          pull: (controller) => {
            if (empty) {
              empty = false;
              controller.enqueue(new Uint8Array(0));
              return;
            }

            empty = true;
            if (pulled === length) {
              controller.close();
              return;
            }

            shared[0] = expected[pulled]!;
            pulled += 1;
            controller.enqueue(shared);
            if (pulled === budget) {
              reached();
            }
          },
        },
        { highWaterMark: 0 },
      );
      const streams = fanOutWithBoundedLag(body, budget, length);
      // Leave one branch unread while the other consumes the first complete block.
      const fast = streams[slow === 'client' ? 'cache' : 'client'].getReader();
      const first = fast.read();
      await filled;
      const head = await first;
      expect(head.done).toBe(false);
      expect(streams.queuedEntries().limit).toBe(1);
      expect(streams.queuedEntries()[slow]).toBeLessThanOrEqual(1);
      expect(streams.queuedEntries()[slow]).toBeGreaterThan(0);
      // Resume both before the next block can exceed the slow branch's lag budget.
      const slowBytes = new Response(streams[slow]).arrayBuffer();
      const tail = await readRemainingChunks(fast, [head.value!]);

      const fastBytes = new Uint8Array(length);
      let offset = 0;
      for (const block of tail) {
        fastBytes.set(block, offset);
        offset += block.byteLength;
      }

      expect(offset).toBe(length);
      expect(fastBytes).toEqual(expected);
      expect(new Uint8Array(await slowBytes)).toEqual(expected);
      expect(streams.abandonedReason()).toBeNull();
    },
    30_000,
  );

  it('copies reused source chunks before the next pull without relying on the queue seam', async () => {
    const expected = Uint8Array.from({ length: 1025 }, (_, index) => index % 251);
    const shared = new Uint8Array(1);
    let offset = 0;
    const source = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => {
          if (offset === expected.length) {
            controller.close();
            return;
          }

          shared[0] = expected[offset]!;
          offset += 1;
          controller.enqueue(shared);
        },
      },
      { highWaterMark: 0 },
    );
    const { client, cache } = fanOutWithBoundedLag(source, 4096);
    const [clientBytes, cacheBytes] = await Promise.all([
      new Response(client).arrayBuffer(),
      new Response(cache).arrayBuffer(),
    ]);
    expect(new Uint8Array(clientBytes)).toEqual(expected);
    expect(new Uint8Array(cacheBytes)).toEqual(expected);
  }, 30_000);

  it('abandons the cache copy once it lags past the budget while the client still gets every byte', async () => {
    const { body } = countingSource(200, 1024);
    const { client, cache, abandonedReason } = fanOutWithBoundedLag(body, 8 * 1024);
    // Nobody reads the cache branch, as when the R2 write has stalled.
    const received = await new Response(client).arrayBuffer();
    expect(received.byteLength).toBe(200 * 1024);
    expect(abandonedReason()).toBe('lag');
    await expect(cache.getReader().read()).rejects.toBeInstanceOf(CacheCopyAbandoned);
  });

  it.live(
    'stops reading the source while the client is a budget behind, so a slow client cannot buffer the body',
    () =>
      Effect.gen(function* () {
        const { state, body } = countingSource(1000, 1024);
        const { client, cache } = fanOutWithBoundedLag(body, 4 * 1024);
        const cacheReader = cache.getReader();
        const clientReader = client.getReader();
        yield* Effect.promise(() => clientReader.read());
        yield* Effect.sleep(Duration.millis(20));

        // The 4 KiB budget plus the chunk in flight, not the 1000 KiB body.
        expect(state.pulled).toBeLessThan(10);
        yield* Effect.promise(() => clientReader.cancel());
        yield* Effect.promise(() =>
          expect(cacheReader.read()).rejects.toBeInstanceOf(CacheCopyAbandoned),
        );
        expect(state.cancelled).toBe(true);
      }),
  );

  it.live(
    'keeps a complete cache copy when the client cancels after the source was fully read',
    () =>
      Effect.gen(function* () {
        // Four 100-byte chunks, then an end-of-stream that only arrives when the source is
        // cancelled: the client disconnects after every byte was read but before the pump saw the
        // end.
        let pulled = 0;
        const body = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              if (pulled >= 4) {
                return new Promise<void>(() => {
                  // End-of-stream never arrives on its own.
                });
              }

              pulled += 1;
              controller.enqueue(new Uint8Array(100).fill(pulled));
              return undefined;
            },
          },
          { highWaterMark: 0 },
        );
        const { client, cache, abandonedReason, abandonedSignal } = fanOutWithBoundedLag(
          body,
          1024 * 1024,
          400,
        );
        const clientReader = client.getReader();
        yield* Effect.promise(() => clientReader.read());
        yield* Effect.promise(() =>
          vi.waitFor(() => {
            expect(pulled).toBe(4);
          }),
        );
        yield* Effect.promise(() => clientReader.cancel());
        const signalled = yield* Effect.raceFirst(
          Effect.promise(() => abandonedSignal).pipe(Effect.as(true)),
          Effect.sleep(Duration.millis(20)).pipe(Effect.as(false)),
        );
        expect(signalled).toBe(false);
        expect(abandonedReason()).toBeNull();
        const fromCache = new Uint8Array(
          yield* Effect.promise(() => new Response(cache).arrayBuffer()),
        );
        expect(fromCache.byteLength).toBe(400);
        expect([fromCache[0], fromCache[399]]).toEqual([1, 4]);
      }),
  );

  it('keeps a complete short final block on late client cancel without a declared length', async () => {
    const bytes = new Uint8Array(500).fill(7);
    const source = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    const { client, cache, abandonedReason } = fanOutWithBoundedLag(source, 1024);
    const reader = cache.getReader();
    expect((await reader.read()).value).toEqual(bytes);
    await client.cancel();
    expect(abandonedReason()).toBeNull();
    expect((await reader.read()).done).toBe(true);
  });

  it('still abandons the copy when the client cancels before the declared length was read', async () => {
    const { body } = countingSource(1000, 100);
    const { client, cache, abandonedReason } = fanOutWithBoundedLag(body, 1024, 100_000);
    const clientReader = client.getReader();
    await clientReader.read();
    await clientReader.cancel();

    expect(abandonedReason()).toBe('client_gone');
    await expect(cache.getReader().read()).rejects.toBeInstanceOf(CacheCopyAbandoned);
  });

  it('delivers the same bytes to both branches when both keep up', async () => {
    const { body } = countingSource(10, 100);
    const { client, cache, abandonedReason } = fanOutWithBoundedLag(body, 1024 * 1024);
    const [fromClient, fromCache] = await Promise.all([
      new Response(client).arrayBuffer(),
      new Response(cache).arrayBuffer(),
    ]);
    expect(fromClient.byteLength).toBe(1000);
    expect(fromCache.byteLength).toBe(1000);
    expect(abandonedReason()).toBeNull();
  });

  it.live(
    'leaves no temporary object and no cached copy when the copy is abandoned, and keeps serving the client',
    () => {
      const name = `pkg-${crypto.randomUUID()}`;
      return Effect.gen(function* () {
        const bucket = env.BUCKET;
        const key = upstreamTarballCacheKey('npmjs', name, `${name}-1.0.0.tgz`);
        const pending: Array<Promise<unknown>> = [];
        const events: Array<unknown> = [];
        const logger = Logger.make<unknown, void>(({ fiber }) => {
          events.push(fiber.getRef(References.CurrentLogAnnotations).event);
        });
        const storage = makeObjectStorage(bucket);
        // An R2 put that never reads its body, so the cache branch backs up.
        const stalledStorage = ObjectStorage.of({
          ...storage,
          put: (putKey, value, options) =>
            putKey.includes('.fill-') ? Effect.never : storage.put(putKey, value, options),
        });
        const { body } = countingSource(100, 1024);
        const client = yield* cacheTarballWhileStreaming({
          key,
          body,
          contentLength: String(100 * 1024),
          contentType: 'application/octet-stream',
          verify: () => Effect.succeed(true),
          limits: { maxLagBytes: 4 * 1024 },
        }).pipe(
          Effect.provideService(ObjectStorage, stalledStorage),
          Effect.provideService(BackgroundWork, { waitUntil: (promise) => pending.push(promise) }),
          Effect.provide([Ids.layer, Logger.layer([logger])]),
        );
        const received = yield* Effect.promise(() => new Response(client).arrayBuffer());
        yield* Effect.forEach(pending, (promise) => Effect.promise(() => promise), {
          // Pending holds at most one background fill promise.
          concurrency: 'unbounded',
        });

        expect(received.byteLength).toBe(100 * 1024);
        expect(events).toContain('npm.upstream.cache_fill_abandoned');
        expect(events).not.toContain('npm.upstream.cache_fill_failed');
        expect(yield* Effect.promise(() => bucket.head(key))).toBeNull();
        const leftovers = yield* Effect.promise(() => bucket.list({ prefix: key }));
        expect(leftovers.objects).toEqual([]);
      });
    },
  );

  it.live('does not cache a tarball over the cacheable size', () =>
    Effect.gen(function* () {
      const { body } = countingSource(1, 10);
      const pending: Array<Promise<unknown>> = [];

      const result = yield* cacheTarballWhileStreaming({
        key: 'npm-cache/tarballs/npmjs/x/too-big.tgz',
        body,
        contentLength: '1000',
        contentType: null,
        verify: () => Effect.succeed(true),
        limits: { maxCacheableBytes: 999 },
      }).pipe(
        Effect.provideService(ObjectStorage, makeObjectStorage(env.BUCKET)),
        Effect.provideService(BackgroundWork, { waitUntil: (promise) => pending.push(promise) }),
        Effect.provide([Ids.layer]),
      );
      expect(result).toBe(body);
      expect(pending).toEqual([]);
    }),
  );
});

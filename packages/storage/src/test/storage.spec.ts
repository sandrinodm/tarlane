import { describe, expect, it } from '@effect/vitest';
import { Cause, DateTime, Effect, Exit } from 'effect';
import { TestClock } from 'effect/testing';

import { ObjectStorage } from '../storage.ts';
import { layerMemoryObjectStorage } from './storage.ts';

describe('layerMemoryObjectStorage', () => {
  it.effect('round-trips put, head and get with metadata and the clock', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(5000);
      const storage = yield* ObjectStorage;
      const put = yield* storage.put('blobs/a', 'hello', {
        httpMetadata: { contentType: 'text/plain' },
        customMetadata: { owner: 'test' },
      });
      const head = yield* storage.head('blobs/a');
      const object = yield* storage.get('blobs/a');
      const headers = new Headers();
      object?.writeHttpMetadata(headers);
      const text = yield* Effect.promise(() => object!.text());

      expect(put).toMatchObject({ key: 'blobs/a', size: 5, customMetadata: { owner: 'test' } });
      expect(put.uploaded.getTime()).toBe(5000);
      expect(head).toMatchObject({
        key: 'blobs/a',
        size: 5,
        httpMetadata: { contentType: 'text/plain' },
      });
      expect(head?.httpEtag).toBe(`"${head?.etag}"`);
      expect(text).toBe('hello');
      expect(headers.get('Content-Type')).toBe('text/plain');
      expect(object?.bodyUsed).toBe(true);
    }).pipe(Effect.provide(layerMemoryObjectStorage)),
  );

  it.effect('reads HTTP metadata given as headers like R2 does', () =>
    Effect.gen(function* () {
      const storage = yield* ObjectStorage;
      const expires = DateTime.toDateUtc(DateTime.makeUnsafe('2026-01-02T03:04:05.000Z'));
      yield* storage.put('blobs/h', 'x', {
        httpMetadata: new Headers({
          'Content-Type': 'application/json',
          'Content-Language': 'en',
          'Content-Disposition': 'attachment',
          'Content-Encoding': 'gzip',
          'Cache-Control': 'no-store',
          Expires: expires.toUTCString(),
        }),
      });
      const head = yield* storage.head('blobs/h');
      const headers = new Headers();
      head?.writeHttpMetadata(headers);

      expect(head?.httpMetadata).toEqual({
        contentType: 'application/json',
        contentLanguage: 'en',
        contentDisposition: 'attachment',
        contentEncoding: 'gzip',
        cacheControl: 'no-store',
        cacheExpiry: expires,
      });
      expect(Object.fromEntries(headers)).toEqual({
        'cache-control': 'no-store',
        'content-disposition': 'attachment',
        'content-encoding': 'gzip',
        'content-language': 'en',
        'content-type': 'application/json',
        expires: expires.toUTCString(),
      });
    }).pipe(Effect.provide(layerMemoryObjectStorage)),
  );

  it.effect('accepts every value type R2 accepts', () =>
    Effect.gen(function* () {
      const storage = yield* ObjectStorage;
      const bytes = new Uint8Array([1, 2, 3]);
      const values = [
        'abc',
        bytes.buffer.slice(0),
        bytes,
        new Blob(['abcd']),
        new Response('abcde').body,
        null,
      ] as const;
      const sizes = [];
      for (const [index, value] of values.entries()) {
        sizes.push((yield* storage.put(`k${index}`, value)).size);
      }

      expect(sizes).toEqual([3, 3, 3, 4, 5, 0]);
    }).pipe(Effect.provide(layerMemoryObjectStorage)),
  );

  it.effect('gives equal content equal etags and different content different ones', () =>
    Effect.gen(function* () {
      const storage = yield* ObjectStorage;
      const a = (yield* storage.put('a', 'same')).etag;
      const b = (yield* storage.put('b', 'same')).etag;
      const c = (yield* storage.put('c', 'other')).etag;

      expect(a).toBe(b);
      expect(a).not.toBe(c);
    }).pipe(Effect.provide(layerMemoryObjectStorage)),
  );

  it.effect('returns null for a missing key and deletes objects', () =>
    Effect.gen(function* () {
      const storage = yield* ObjectStorage;
      const missing = yield* storage.get('nope');
      yield* storage.put('a', '1');
      yield* storage.put('b', '2');
      yield* storage.put('c', '3');
      yield* storage.delete('a');
      yield* storage.deleteQuietly(['b', 'never-existed']);
      const remaining = (yield* storage.list()).objects.map((object) => object.key);

      expect(missing).toBeNull();
      expect(remaining).toEqual(['c']);
    }).pipe(Effect.provide(layerMemoryObjectStorage)),
  );

  it.effect('lists by prefix and pages with limit and cursor', () =>
    Effect.gen(function* () {
      const storage = yield* ObjectStorage;
      for (const key of ['a/1', 'a/2', 'a/3', 'b/1']) {
        yield* storage.put(key, key);
      }

      const first = yield* storage.list({ prefix: 'a/', limit: 2 });
      const secondOptions: R2ListOptions = first.truncated
        ? { prefix: 'a/', limit: 2, cursor: first.cursor }
        : { prefix: 'a/', limit: 2 };
      const second = yield* storage.list(secondOptions);

      expect(first.objects.map((object) => object.key)).toEqual(['a/1', 'a/2']);
      expect(first.truncated).toBe(true);
      expect(second.objects.map((object) => object.key)).toEqual(['a/3']);
      expect(second.truncated).toBe(false);
    }).pipe(Effect.provide(layerMemoryObjectStorage)),
  );

  it.effect('starts empty on every build', () =>
    Effect.gen(function* () {
      yield* ObjectStorage.use((storage) => storage.put('a', '1')).pipe(
        Effect.provide(layerMemoryObjectStorage),
      );

      const listed = yield* ObjectStorage.use((storage) => storage.list()).pipe(
        Effect.provide(layerMemoryObjectStorage),
      );
      expect(listed.objects).toEqual([]);
    }),
  );

  it.effect('dies for options and operations it does not model', () =>
    Effect.gen(function* () {
      const storage = yield* ObjectStorage;
      const outcomes: Array<Exit.Exit<unknown, unknown>> = [
        yield* Effect.exit(storage.get('a', { range: { offset: 1 } })),
        yield* Effect.exit(storage.list({ delimiter: '/' })),
        yield* Effect.exit(storage.put('a', 'x', { sha256: 'abc' })),
        yield* Effect.exit(storage.createMultipartUpload('a')),
        yield* Effect.exit(storage.use('custom', 'a', () => Promise.resolve(1))),
      ];
      for (const outcome of outcomes) {
        expect(outcome._tag).toBe('Failure');
        expect(Exit.isFailure(outcome) ? Cause.pretty(outcome.cause) : '').toContain(
          'not supported by the memory layer',
        );
      }
    }).pipe(Effect.provide(layerMemoryObjectStorage)),
  );
});

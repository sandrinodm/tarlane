import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';

import {
  CookieJar,
  Cookies,
  CurrentRequest,
  RecordedHeaders,
  ResponseHeaders,
} from './request.server.ts';

describe('request services', () => {
  it.effect('derives the client address, user agent and path from a fixed request', () =>
    Effect.gen(function* () {
      const current = yield* CurrentRequest;
      expect(yield* current.ipAddress).toBe('203.0.113.9');
      expect(yield* current.userAgent).toBe('vitest');
      expect(yield* current.path).toBe('/api/thing');
      expect((yield* current.request).method).toBe('POST');
    }).pipe(
      Effect.provide(
        CurrentRequest.layerTest(
          new Request('https://app.example.com/api/thing?code=secret', {
            method: 'POST',
            headers: {
              'CF-Connecting-IP': ' 203.0.113.9 ',
              'User-Agent': 'vitest',
              'X-Forwarded-For': '10.0.0.1',
            },
          }),
        ),
      ),
    ),
  );

  it.effect('ignores X-Forwarded-For when CF-Connecting-IP is absent', () =>
    Effect.gen(function* () {
      expect(yield* (yield* CurrentRequest).ipAddress).toBeNull();
      expect(yield* (yield* CurrentRequest).userAgent).toBeNull();
    }).pipe(
      Effect.provide(
        CurrentRequest.layerFor(
          new Request('https://app.example.com/', {
            headers: { 'X-Forwarded-For': '198.51.100.7, 10.0.0.1' },
          }),
        ),
      ),
    ),
  );

  it.effect('reads request cookies and records written and deleted cookies', () =>
    Effect.gen(function* () {
      const cookies = yield* Cookies;
      const jar = yield* CookieJar;

      expect(yield* cookies.get('a')).toBe('1');
      expect(yield* cookies.get('missing')).toBeUndefined();
      yield* cookies.set('b', '2', { path: '/', maxAge: 60 });
      yield* cookies.delete('a', { path: '/' });

      expect(jar.written).toEqual([
        { action: 'set', name: 'b', value: '2', options: { path: '/', maxAge: 60 } },
        { action: 'delete', name: 'a', value: undefined, options: { path: '/' } },
      ]);
    }).pipe(Effect.provide(Cookies.layerTest({ a: '1' }))),
  );

  it.effect('gives every layer build its own jar', () =>
    Effect.gen(function* () {
      yield* (yield* Cookies).set('x', '1', {});
      return (yield* CookieJar).written.length;
    }).pipe(
      Effect.provide(Cookies.layerTest()),
      Effect.flatMap((first) =>
        Effect.gen(function* () {
          expect(first).toBe(1);
          return (yield* CookieJar).written.length;
        }).pipe(Effect.provide(Cookies.layerTest())),
      ),
      Effect.tap((second) => Effect.sync(() => expect(second).toBe(0))),
    ),
  );

  it.effect('records response headers', () =>
    Effect.gen(function* () {
      yield* (yield* ResponseHeaders).set('cache-control', 'no-store');

      expect((yield* RecordedHeaders).headers.get('Cache-Control')).toBe('no-store');
    }).pipe(Effect.provide(ResponseHeaders.layerTest())),
  );
});

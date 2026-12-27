import { afterEach, describe, expect, it, vi } from '@effect/vitest';
import { Effect, Exit, Schedule, Tracer } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';

import { isUnsafeUrlFailure, layerHttpClient, layerPublicHttpClientWith } from './client.ts';
import { PublicFetch } from './effect.ts';

/**
 * Resolver that sends `private.example.com` to a private address and every other host to a public
 * one.
 */
const resolver = (hostname: string) =>
  Promise.resolve(hostname === 'private.example.com' ? ['10.0.0.5'] : ['93.184.216.34']);

const layer = layerPublicHttpClientWith({ resolve: resolver });

/**
 * Runs a request through the guarded client, with `upstream` as the transport, and yields its exit.
 */
function execute(request: HttpClientRequest.HttpClientRequest, upstream: typeof globalThis.fetch) {
  return Effect.exit(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.execute(request);
      return yield* response.text;
    }).pipe(Effect.provide(layer), Effect.provideService(PublicFetch, upstream)),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const blockedTargets = [
  ['a loopback address', 'https://127.0.0.1/'],
  ['a hostname resolving to a private address', 'https://private.example.com/'],
  ['a non-HTTPS URL', 'http://registry.example.com/'],
] as const;

/**
 * Extracts the URL string from a recorded `fetch` input argument.
 */
function fetchInputUrl(
  input: Parameters<typeof globalThis.fetch>[0] | undefined,
): string | undefined {
  if (typeof input === 'string') {
    return input;
  }

  if (input instanceof URL) {
    return input.href;
  }

  return input?.url;
}

describe('layerPublicHttpClient', () => {
  it.effect('sends public requests with method, headers and body intact', () =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(new Response('pong')));
      const exit = yield* execute(
        HttpClientRequest.post('https://registry.example.com/ping').pipe(
          HttpClientRequest.setHeader('X-Test', 'yes'),
          HttpClientRequest.bodyText('hello', 'text/plain'),
        ),
        upstream,
      );
      expect(Exit.isSuccess(exit) ? exit.value : exit).toBe('pong');
      expect(upstream).toHaveBeenCalledTimes(1);
      const call = upstream.mock.calls[0];
      expect(call).toBeDefined();
      const [url, init] = call ?? [];
      expect(fetchInputUrl(url)).toBe('https://registry.example.com/ping');
      expect(init?.method).toBe('POST');
      expect(new Headers(init?.headers).get('x-test')).toBe('yes');
      expect(yield* Effect.promise(() => new Response(init?.body).text())).toBe('hello');
    }),
  );

  for (const [name, url] of blockedTargets) {
    it.effect(`blocks ${name}`, () =>
      Effect.gen(function* () {
        const upstream = vi.fn<typeof globalThis.fetch>(() =>
          Promise.resolve(new Response('should not be reached')),
        );
        const exit = yield* execute(HttpClientRequest.get(url), upstream);
        expect(Exit.isFailure(exit)).toBe(true);
        const failure = Exit.isFailure(exit) ? exit.cause : undefined;
        const error = failure?.reasons.find((reason) => reason._tag === 'Fail');
        expect(error?._tag === 'Fail' && isUnsafeUrlFailure(error.error)).toBe(true);
        expect(error?._tag === 'Fail' && error.error.reason._tag).toBe('InvalidUrlError');
        expect(upstream).not.toHaveBeenCalled();
      }),
    );
  }

  it.effect('blocks a redirect to a private address before following it', () =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof globalThis.fetch>(() =>
        Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { Location: 'https://private.example.com/' },
          }),
        ),
      );
      const exit = yield* execute(
        HttpClientRequest.get('https://registry.example.com/start'),
        upstream,
      );
      const error = Exit.isFailure(exit)
        ? exit.cause.reasons.find((reason) => reason._tag === 'Fail')
        : undefined;
      expect(error?._tag === 'Fail' && isUnsafeUrlFailure(error.error)).toBe(true);
      expect(upstream).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect('keeps the guard when the caller provides its own FetchHttpClient.Fetch', () =>
    Effect.gen(function* () {
      const bypass = vi.fn<typeof globalThis.fetch>(() =>
        Promise.resolve(new Response('bypassed')),
      );
      const upstream = vi.fn<typeof globalThis.fetch>(() =>
        Promise.resolve(new Response('should not be reached')),
      );
      const exit = yield* execute(HttpClientRequest.get('https://127.0.0.1/'), upstream).pipe(
        Effect.provideService(FetchHttpClient.Fetch, (input, init) => bypass(input, init)),
      );
      const error = Exit.isFailure(exit)
        ? exit.cause.reasons.find((reason) => reason._tag === 'Fail')
        : undefined;
      expect(error?._tag === 'Fail' && isUnsafeUrlFailure(error.error)).toBe(true);
      expect(bypass).not.toHaveBeenCalled();
      expect(upstream).not.toHaveBeenCalled();
    }),
  );

  it.effect('does not let retryTransient retry a blocked target', () => {
    const lookups: Array<string> = [];

    return Effect.gen(function* () {
      const client = (yield* HttpClient.HttpClient).pipe(HttpClient.retryTransient({ times: 3 }));
      const exit = yield* Effect.exit(client.get('https://private.example.com/'));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(lookups).toEqual(['private.example.com']);
    }).pipe(
      Effect.provide(
        layerPublicHttpClientWith({
          resolve: (hostname) => {
            lookups.push(hostname);
            return resolver(hostname);
          },
        }),
      ),
      Effect.provideService(PublicFetch, () =>
        Promise.resolve(new Response('should not be reached')),
      ),
    );
  });

  // The retry schedule waits on real time, so this one runs on the live clock.
  it.live('re-runs the guard when retryTransient retries a network failure', () => {
    const lookups: Array<string> = [];
    let calls = 0;

    return Effect.gen(function* () {
      const client = (yield* HttpClient.HttpClient).pipe(
        HttpClient.retryTransient({ times: 1, schedule: Schedule.spaced('1 millis') }),
      );
      const response = yield* client.get('https://registry.example.com/');
      expect(yield* response.text).toBe('ok');
      expect(calls).toBe(2);
      expect(lookups).toEqual(['registry.example.com', 'registry.example.com']);
    }).pipe(
      Effect.provide(
        layerPublicHttpClientWith({
          resolve: (hostname) => {
            lookups.push(hostname);
            return resolver(hostname);
          },
        }),
      ),
      Effect.provideService(PublicFetch, () =>
        ++calls === 1
          ? Promise.reject(new TypeError('network down'))
          : Promise.resolve(new Response('ok')),
      ),
    );
  });

  it.effect('does not report ordinary network failures as unsafe', () =>
    Effect.gen(function* () {
      const exit = yield* execute(HttpClientRequest.get('https://registry.example.com/'), () =>
        Promise.reject(new TypeError('network down')),
      );
      const error = Exit.isFailure(exit)
        ? exit.cause.reasons.find((reason) => reason._tag === 'Fail')
        : undefined;
      expect(error?._tag === 'Fail' && isUnsafeUrlFailure(error.error)).toBe(false);
    }),
  );

  // The timeout waits on real time, so this one runs on the live clock.
  it.live('aborts the underlying request when the fiber is interrupted', () =>
    Effect.gen(function* () {
      let aborted = false;
      const client = yield* HttpClient.HttpClient;
      yield* client.get('https://registry.example.com/slow').pipe(
        Effect.timeoutOption(20),
        Effect.provideService(
          PublicFetch,
          (_url, init) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => {
                aborted = true;
                reject(new Error('aborted'));
              });
            }),
        ),
      );

      expect(aborted).toBe(true);
    }).pipe(Effect.provide(layer)),
  );
});

describe('layerHttpClient', () => {
  it.effect('sees a global fetch that is stubbed after the layer was built', () =>
    Effect.gen(function* () {
      // Build and use the client once with one stub, then replace the stub: the
      // second request must reach it.
      const first = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(new Response('first')));
      vi.stubGlobal('fetch', first);
      const client = yield* HttpClient.HttpClient;
      expect(yield* (yield* client.get('https://api.example.com/one')).text).toBe('first');
      expect(first.mock.calls[0]?.[0]).toBe('https://api.example.com/one');

      const second = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(new Response('second')));
      vi.stubGlobal('fetch', second);
      expect(yield* (yield* client.get('https://api.example.com/two')).text).toBe('second');
      expect(first).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(layerHttpClient)),
  );

  it.effect('sends no trace headers, even inside a span', () =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(new Response('ok')));
      vi.stubGlobal('fetch', upstream);
      const client = yield* HttpClient.HttpClient;
      const names: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          names.push(options.name);
          return new Tracer.NativeSpan(options);
        },
      });
      yield* client
        .get('https://api.example.com/traced?code=private-auth-code')
        .pipe(Effect.withSpan('caller'), Effect.withTracer(tracer));
      expect(names).toEqual(['caller']);

      const headers = new Headers(upstream.mock.calls[0]?.[1]?.headers);
      expect(headers.get('traceparent')).toBeNull();
      expect(headers.get('b3')).toBeNull();
    }).pipe(Effect.provide(layerHttpClient)),
  );

  it.effect('does not apply the SSRF guard', () =>
    Effect.gen(function* () {
      vi.stubGlobal(
        'fetch',
        vi.fn(() => Promise.resolve(new Response('reached'))),
      );
      const client = yield* HttpClient.HttpClient;
      expect(yield* (yield* client.get('http://127.0.0.1/')).text).toBe('reached');
    }).pipe(Effect.provide(layerHttpClient)),
  );
});

describe('isUnsafeUrlFailure', () => {
  it('is false for unrelated values', () => {
    expect(isUnsafeUrlFailure(new Error('boom'))).toBe(false);
    expect(isUnsafeUrlFailure(undefined)).toBe(false);
    expect(isUnsafeUrlFailure('UnsafeUrlError')).toBe(false);
  });
});

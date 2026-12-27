import { describe, expect, it } from '@effect/vitest';
import { Deferred, Effect, Exit, Fiber, Layer, Predicate, Schedule, Schema, Stream } from 'effect';
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
} from 'effect/http';
import { TestClock } from 'effect/testing';

import { findUnsafeUrlError } from './client.ts';
import {
  assertPublicHttpsUrl,
  DnsLookupError,
  fetchPublicUrl,
  layerPublicHttpClientNoDeps,
  PublicDns,
  PublicFetch,
  PublicFetchError,
  resolvesToPublicAddresses,
  UnsafeUrlError,
} from './effect.ts';

/**
 * One `fetch` call seen by a fake.
 */
type FetchCall = {
  /**
   * Target of the call.
   */
  url: URL;

  /**
   * Options the guard passed to `fetch`.
   */
  init: RequestInit;
};

/**
 * Builds a fake `fetch` that records its calls and answers from `handler`.
 */
function fakeFetch(handler: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<FetchCall> = [];
  const fetch: typeof globalThis.fetch = async (input, init = {}) => {
    const url =
      input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
    calls.push({ url, init });
    return handler(url, init);
  };
  return { fetch, calls };
}

/**
 * Addresses used by the guarded-request cases below.
 */
const staticDns = PublicDns.layerStatic({
  'registry.example.com': ['104.16.0.1'],
  'cdn.example.com': ['2606:4700::1111'],
  'rebind.example.com': ['104.16.0.1', '10.0.0.5'],
  'metadata.example.com': ['169.254.169.254'],
});

/**
 * The typed failure of an exit, or undefined for a success or a defect.
 */
function failureOf<A, E>(exit: Exit.Exit<A, E>): E | undefined {
  if (Exit.isSuccess(exit)) {
    return undefined;
  }

  const reason = exit.cause.reasons.find((candidate) => candidate._tag === 'Fail');
  return reason?._tag === 'Fail' ? reason.error : undefined;
}

/**
 * Reads a request body that a runner handed to `fetch`, whatever its representation.
 */
function bodyOf(body: RequestInit['body']): Promise<string | null> {
  return body === null || body === undefined ? Promise.resolve(null) : new Response(body).text();
}

/**
 * What the shared cases need from either entry point.
 */
type Outcome = {
  /**
   * HTTP status of the final response.
   */
  status: number;

  /**
   * Body of the final response.
   */
  text: string;
};

/**
 * Union of typed errors that either guarded request runner can fail with.
 */
type RunnerError =
  | UnsafeUrlError
  | DnsLookupError
  | PublicFetchError
  | HttpClientError.HttpClientError;

/**
 * A way of making a guarded request: the Promise-shaped `Response` API or the `HttpClient`.
 */
type Runner = {
  /**
   * Label used in test names.
   */
  name: string;

  /**
   * Makes a request and reads the final response.
   */
  run: (url: string, init?: RequestInit) => Effect.Effect<Outcome, RunnerError, PublicDns>;
};

const fetchRunner: Runner = {
  name: 'fetchPublicUrl',
  run: (url, init) =>
    Effect.gen(function* () {
      const response = yield* fetchPublicUrl(url, init);
      return { status: response.status, text: yield* Effect.promise(() => response.text()) };
    }),
};

/**
 * Builds a POST request with a raw, unconverted body.
 */
function post(body: unknown) {
  return HttpClientRequest.post('https://registry.example.com/up').pipe(
    HttpClientRequest.setBody(HttpBody.raw(body)),
  );
}

/**
 * Builds an Effect `HttpClientRequest` from a `fetch`-style `RequestInit`.
 */
function buildClientRequest(url: string, init: RequestInit): HttpClientRequest.HttpClientRequest {
  const headers = Object.fromEntries(new Headers(init.headers));
  const method = (init.method ?? 'GET').toUpperCase();
  const base =
    method === 'POST'
      ? HttpClientRequest.post(url, { headers })
      : HttpClientRequest.get(url, { headers });
  return typeof init.body === 'string'
    ? HttpClientRequest.bodyText(base, init.body, headers['content-type'])
    : base;
}

const clientRunner: Runner = {
  name: 'layerPublicHttpClientNoDeps',
  run: (url, init = {}) =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const request = buildClientRequest(url, init);
      const response = yield* client.execute(request);
      return { status: response.status, text: yield* response.text };
    }).pipe(Effect.provide(layerPublicHttpClientNoDeps)),
};

/**
 * Fake upstream redirecting `/start` to `location` with `status`.
 */
function redirectingTo(status: number, location: string) {
  return fakeFetch((url) =>
    url.pathname === '/start'
      ? new Response(null, { status, headers: { Location: location } })
      : new Response('ok'),
  );
}

/**
 * Messages of every error in a failure that can be inspected.
 */
function messagesOf(error: unknown) {
  return [
    findUnsafeUrlError(error)?.message,
    Schema.is(PublicFetchError)(error) ? error.message : undefined,
  ].filter(Predicate.isNotUndefined);
}

/**
 * Serializes an error cause (including non-enumerable properties) for leak assertions.
 */
function serializeCause(cause: unknown): string {
  return JSON.stringify(cause, Object.getOwnPropertyNames(Object(cause)));
}

/**
 * Fake DoH endpoint answering by record type.
 */
function dohFake(
  handler: (name: string, type: string) => Response | Promise<Response> = (_name, type) =>
    Response.json({
      Status: 0,
      Answer: [
        type === 'A'
          ? { type: 1, data: '104.16.0.1', TTL: 60 }
          : { type: 28, data: '2606:4700::1111', TTL: 120 },
      ],
    }),
) {
  return fakeFetch((url) =>
    handler(url.searchParams.get('name') ?? '', url.searchParams.get('type') ?? ''),
  );
}

/**
 * Resolves hostnames through the DoH layer backed by `fake`, in one fiber so the cache is shared.
 */
function withDoh<A, E>(
  fake: { fetch: typeof globalThis.fetch },
  use: (dns: PublicDns['Service']) => Effect.Effect<A, E>,
) {
  return PublicDns.use(use).pipe(
    Effect.provide(PublicDns.layerDoh),
    Effect.provideService(PublicFetch, fake.fetch),
  );
}

/**
 * A DNS layer that counts the lookups it serves.
 */
function countingDns(lookups: Array<string>) {
  return Layer.succeed(PublicDns, {
    resolve: (hostname) => {
      lookups.push(hostname);
      return Effect.succeed(hostname === 'private.example.com' ? ['10.0.0.5'] : ['93.184.216.34']);
    },
  });
}

/**
 * Runs `effect` with the fake `fetch` and the static addresses, and yields its exit.
 */
function exitWith<A, E>(
  effect: Effect.Effect<A, E, PublicDns>,
  fake: { fetch: typeof globalThis.fetch },
  dns: Layer.Layer<PublicDns> = staticDns,
) {
  return effect.pipe(
    Effect.provide(dns),
    Effect.provideService(PublicFetch, fake.fetch),
    Effect.exit,
  );
}

describe.each([fetchRunner, clientRunner])('guarded requests through $name', (runner) => {
  it.effect('fetches public HTTPS URLs with redirects handled by the guard', () =>
    Effect.gen(function* () {
      const upstream = fakeFetch(() => new Response('ok'));
      const exit = yield* exitWith(runner.run('https://registry.example.com/pkg'), upstream);
      expect(Exit.isSuccess(exit) && exit.value).toEqual({ status: 200, text: 'ok' });
      expect(upstream.calls).toHaveLength(1);
      expect(String(upstream.calls[0]?.url)).toBe('https://registry.example.com/pkg');
      expect(upstream.calls[0]?.init.redirect).toBe('manual');
    }),
  );

  it.effect.each([
    ['http://registry.example.com/pkg', 'non_https'],
    ['https://registry.internal/pkg', 'non_public_host'],
    ['https://10.0.0.5/pkg', 'non_public_host'],
    ['https://metadata.example.com/pkg', 'non_public_address'],
    ['https://rebind.example.com/pkg', 'non_public_address'],
    ['https://unresolvable.example.com/pkg', 'non_public_address'],
  ] as const)('refuses %s (%s) without connecting', ([url, reason]) =>
    Effect.gen(function* () {
      const upstream = fakeFetch(() => new Response('ok'));
      const exit = yield* exitWith(runner.run(url), upstream);
      expect(findUnsafeUrlError(failureOf(exit))?.reason).toBe(reason);
      expect(upstream.calls).toHaveLength(0);
    }),
  );

  it.effect('follows redirects to public hosts', () =>
    Effect.gen(function* () {
      const upstream = fakeFetch((url) =>
        url.hostname === 'registry.example.com'
          ? new Response(null, {
              status: 302,
              headers: { Location: 'https://cdn.example.com/pkg.tgz' },
            })
          : new Response('tarball'),
      );
      const exit = yield* exitWith(runner.run('https://registry.example.com/pkg.tgz'), upstream);
      expect(Exit.isSuccess(exit) && exit.value.text).toBe('tarball');
      expect(upstream.calls).toHaveLength(2);
    }),
  );

  it.effect('sets redirect: manual on every hop, whatever the caller asked for', () =>
    Effect.gen(function* () {
      const upstream = fakeFetch((url) =>
        url.hostname === 'registry.example.com'
          ? new Response(null, {
              status: 302,
              headers: { Location: 'https://cdn.example.com/pkg.tgz' },
            })
          : new Response('tarball'),
      );
      yield* exitWith(
        runner.run('https://registry.example.com/pkg.tgz', { redirect: 'follow' }),
        upstream,
      );

      expect(upstream.calls.map((call) => call.init.redirect)).toEqual(['manual', 'manual']);
    }),
  );

  it.effect('refuses redirects to non-public hosts before requesting them', () =>
    Effect.gen(function* () {
      const upstream = fakeFetch(
        () =>
          new Response(null, {
            status: 307,
            headers: { Location: 'https://metadata.example.com/latest' },
          }),
      );
      const exit = yield* exitWith(runner.run('https://registry.example.com/pkg'), upstream);
      expect(findUnsafeUrlError(failureOf(exit))?.reason).toBe('non_public_address');
      expect(upstream.calls).toHaveLength(1);
    }),
  );

  it.effect('refuses a redirect to plain HTTP', () =>
    Effect.gen(function* () {
      const upstream = fakeFetch(
        () =>
          new Response(null, {
            status: 301,
            headers: { Location: 'http://registry.example.com/downgrade' },
          }),
      );
      const exit = yield* exitWith(runner.run('https://registry.example.com/pkg'), upstream);
      expect(findUnsafeUrlError(failureOf(exit))?.reason).toBe('non_https');
      expect(upstream.calls).toHaveLength(1);
    }),
  );

  it.effect('stops after the default five redirects', () =>
    Effect.gen(function* () {
      const upstream = fakeFetch(
        () =>
          new Response(null, {
            status: 301,
            headers: { Location: 'https://registry.example.com/loop' },
          }),
      );
      const exit = yield* exitWith(runner.run('https://registry.example.com/loop'), upstream);
      const error = findUnsafeUrlError(failureOf(exit));
      expect(error?.reason).toBe('too_many_redirects');
      expect(error?.message).toBe('Too many redirects fetching https://registry.example.com');
      expect(upstream.calls).toHaveLength(6);
    }),
  );

  it.effect('cancels the body of a redirect response before the next hop', () =>
    Effect.gen(function* () {
      let cancelled = false;
      let cancelledBeforeNextHop = false;
      const upstream = fakeFetch((url) => {
        if (url.hostname === 'cdn.example.com') {
          cancelledBeforeNextHop = cancelled;
          return new Response('tarball');
        }

        const body = new ReadableStream({
          pull: (controller) => controller.enqueue(new Uint8Array([1])),
          cancel: () => {
            cancelled = true;
          },
        });
        return new Response(body, {
          status: 302,
          headers: { Location: 'https://cdn.example.com/pkg.tgz' },
        });
      });
      yield* exitWith(runner.run('https://registry.example.com/pkg.tgz'), upstream);

      expect(cancelled).toBe(true);
      expect(cancelledBeforeNextHop).toBe(true);
    }),
  );

  describe('redirect request rewriting', () => {
    const signedPost = {
      method: 'POST',
      body: '{"event":"package:publish"}',
      headers: {
        Authorization: 'Bearer secret',
        Cookie: 'session=1',
        'Content-Type': 'application/json',
        'User-Agent': 'tarlane-test',
        'x-npm-signature': 'sha256=abc',
      },
    };

    it.effect.each([301, 302, 303])('replays a POST as a bodyless GET after %s', (status) =>
      Effect.gen(function* () {
        const upstream = redirectingTo(status, '/next');
        yield* exitWith(runner.run('https://registry.example.com/start', signedPost), upstream);

        const init = upstream.calls[1]?.init;
        expect(init?.method).toBe('GET');
        expect(init?.body ?? null).toBeNull();
        expect(new Headers(init?.headers).get('Content-Type')).toBeNull();
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer secret');
      }),
    );

    it.effect.each([307, 308])('keeps the method and body after %s', (status) =>
      Effect.gen(function* () {
        const upstream = redirectingTo(status, '/next');
        yield* exitWith(runner.run('https://registry.example.com/start', signedPost), upstream);

        const init = upstream.calls[1]?.init;
        expect(init?.method).toBe('POST');
        expect(yield* Effect.promise(() => bodyOf(init?.body))).toBe(signedPost.body);
      }),
    );

    it.effect('drops credentials and non-safelisted headers on a cross-origin hop', () =>
      Effect.gen(function* () {
        const upstream = redirectingTo(307, 'https://cdn.example.com/next');
        yield* exitWith(runner.run('https://registry.example.com/start', signedPost), upstream);

        const headers = new Headers(upstream.calls[1]?.init.headers);
        expect(headers.get('Authorization')).toBeNull();
        expect(headers.get('Cookie')).toBeNull();
        expect(headers.get('x-npm-signature')).toBeNull();
        expect(headers.get('Content-Type')).toBe('application/json');
        expect(headers.get('User-Agent')).toBe('tarlane-test');
      }),
    );
  });

  const secretPath = '/private/path?token=secret';

  describe('error text', () => {
    it.effect.each([
      `http://registry.example.com${secretPath}`,
      `https://registry.internal${secretPath}`,
      `https://metadata.example.com${secretPath}`,
    ])('never includes the path or query of a refused URL (%s)', (url) =>
      Effect.gen(function* () {
        const exit = yield* exitWith(
          runner.run(url),
          fakeFetch(() => new Response('ok')),
        );
        const messages = messagesOf(failureOf(exit));
        expect(messages.length).toBeGreaterThan(0);
        for (const message of messages) {
          expect(message).not.toContain('token=secret');
          expect(message).not.toContain('/private');
        }
      }),
    );

    it.effect(
      'never includes the path or query of a redirect target or origin when redirects run out',
      () =>
        Effect.gen(function* () {
          const upstream = fakeFetch(
            () =>
              new Response(null, {
                status: 301,
                headers: { Location: `https://registry.example.com${secretPath}` },
              }),
          );
          const exit = yield* exitWith(
            runner.run(`https://registry.example.com${secretPath}`),
            upstream,
          );
          const message = findUnsafeUrlError(failureOf(exit))?.message ?? '';
          expect(message).toContain('registry.example.com');
          expect(message).not.toContain('token=secret');
          expect(message).not.toContain('/private');
        }),
    );
  });

  it.effect('fails closed when the DNS lookup fails, without connecting', () =>
    Effect.gen(function* () {
      const upstream = fakeFetch(() => new Response('ok'));
      const failingDns = Layer.succeed(PublicDns, {
        resolve: (hostname) =>
          Effect.fail(
            new DnsLookupError({ hostname, reason: 'transport', message: 'DNS is down' }),
          ),
      });
      const exit = yield* exitWith(
        runner.run('https://registry.example.com/pkg'),
        upstream,
        failingDns,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(findUnsafeUrlError(failureOf(exit))).toBeUndefined();
      expect(upstream.calls).toHaveLength(0);
    }),
  );

  it.effect(
    'reports a network failure as a request failure that is not an unsafe-URL refusal',
    () =>
      Effect.gen(function* () {
        const upstream = fakeFetch(() => Promise.reject(new TypeError('network down')));
        const exit = yield* exitWith(runner.run('https://registry.example.com/pkg'), upstream);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(findUnsafeUrlError(failureOf(exit))).toBeUndefined();
      }),
  );

  it.effect('aborts the in-flight fetch when the fiber is interrupted', () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      let signal: AbortSignal | undefined;
      const upstream = fakeFetch(
        (_url, init) =>
          new Promise<Response>(() => {
            signal = init.signal ?? undefined;
            Deferred.doneUnsafe(started, Exit.void);
          }),
      );
      const fiber = yield* exitWith(runner.run('https://registry.example.com/slow'), upstream).pipe(
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      expect(signal?.aborted).toBe(false);
      yield* Fiber.interrupt(fiber);

      expect(signal?.aborted).toBe(true);
    }),
  );
});

describe('fetchPublicUrl', () => {
  it.effect('stops after maxRedirects hops', () =>
    Effect.gen(function* () {
      const upstream = fakeFetch(
        () =>
          new Response(null, {
            status: 301,
            headers: { Location: 'https://registry.example.com/loop' },
          }),
      );
      const exit = yield* exitWith(
        fetchPublicUrl('https://registry.example.com/loop', {}, { maxRedirects: 2 }),
        upstream,
      );
      expect(failureOf(exit)).toMatchObject({
        _tag: 'UnsafeUrlError',
        reason: 'too_many_redirects',
      });
      expect(upstream.calls).toHaveLength(3);
    }),
  );

  it.effect('returns the redirect response when redirects are manual', () =>
    Effect.gen(function* () {
      const upstream = fakeFetch(
        () =>
          new Response(null, {
            status: 302,
            headers: { Location: 'https://cdn.example.com/next' },
          }),
      );
      const exit = yield* exitWith(
        fetchPublicUrl('https://registry.example.com/start', {
          method: 'POST',
          body: 'x',
          redirect: 'manual',
        }),
        upstream,
      );
      expect(Exit.isSuccess(exit) && exit.value.status).toBe(302);
      expect(upstream.calls).toHaveLength(1);
    }),
  );

  it.effect('fails on a redirect, and releases it, when redirects are an error', () =>
    Effect.gen(function* () {
      let cancelled = false;
      const upstream = fakeFetch(
        () =>
          new Response(new ReadableStream({ cancel: () => void (cancelled = true) }), {
            status: 302,
            headers: { Location: 'https://cdn.example.com/next?token=secret' },
          }),
      );
      const exit = yield* exitWith(
        fetchPublicUrl('https://registry.example.com/start', { redirect: 'error' }),
        upstream,
      );
      const error = failureOf(exit);
      expect(error).toBeInstanceOf(PublicFetchError);
      expect(
        serializeCause(Schema.is(PublicFetchError)(error) ? error.cause : undefined),
      ).not.toContain('secret');
      expect(upstream.calls.map((call) => call.init.redirect)).toEqual(['manual']);
      expect(cancelled).toBe(true);
    }),
  );

  it.effect('refuses an unparseable URL without echoing it', () =>
    Effect.gen(function* () {
      const upstream = fakeFetch(() => new Response('ok'));
      const exit = yield* exitWith(fetchPublicUrl('https://[bad/?token=secret'), upstream);
      const error = failureOf(exit);
      expect(error).toBeInstanceOf(PublicFetchError);
      expect(error).toMatchObject({ origin: '' });
      expect(
        serializeCause(Schema.is(PublicFetchError)(error) ? error.cause : undefined),
      ).not.toContain('secret');
      expect(upstream.calls).toHaveLength(0);
    }),
  );

  it.effect('combines the caller signal with the interruption signal', () => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const upstream = fakeFetch(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
            Deferred.doneUnsafe(started, Exit.void);
          }),
      );
      const fiber = yield* exitWith(
        fetchPublicUrl('https://registry.example.com/slow', { signal: controller.signal }),
        upstream,
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      controller.abort();
      const exit = yield* Fiber.join(fiber);
      expect(failureOf(exit)).toBeInstanceOf(PublicFetchError);
    });
  });

  it.effect('wraps a network failure in PublicFetchError carrying the origin only', () =>
    Effect.gen(function* () {
      const nested = Object.assign(
        new Error(
          'TLS handshake failed for https://registry.example.com/hooks/secret-path?k=s3cr3t',
        ),
        { code: 'ECONNRESET' },
      );
      const cause = new TypeError(
        'fetch failed: https://registry.example.com/hooks/secret-path?k=s3cr3t',
        { cause: nested },
      );
      const upstream = fakeFetch(() => Promise.reject(cause));
      const exit = yield* exitWith(
        fetchPublicUrl('https://registry.example.com/hooks/secret-path?k=s3cr3t'),
        upstream,
      );
      const error = failureOf(exit);
      expect(error).toBeInstanceOf(PublicFetchError);
      expect(error).toMatchObject({ origin: 'https://registry.example.com' });
      expect(Schema.is(PublicFetchError)(error) ? error.message : '').not.toContain('secret-path');
      expect(Schema.is(PublicFetchError)(error) ? error.message : '').not.toContain('s3cr3t');

      const serializedCause = serializeCause(
        Schema.is(PublicFetchError)(error) ? error.cause : undefined,
      );
      expect(serializedCause).toContain('TypeError');
      expect(serializedCause).toContain('ECONNRESET');
      expect(serializedCause).not.toContain('secret-path');
      expect(serializedCause).not.toContain('s3cr3t');
    }),
  );

  it.effect('wraps an unparseable redirect location without echoing it', () =>
    Effect.gen(function* () {
      const upstream = fakeFetch(
        () =>
          new Response(null, { status: 302, headers: { Location: 'https://[bad/?token=secret' } }),
      );
      const exit = yield* exitWith(fetchPublicUrl('https://registry.example.com/start'), upstream);
      const error = failureOf(exit);
      expect(error).toBeInstanceOf(PublicFetchError);
      expect(
        serializeCause(Schema.is(PublicFetchError)(error) ? error.cause : undefined),
      ).not.toContain('token=secret');
    }),
  );

  it.effect('uses the global fetch at call time when PublicFetch is not provided', () =>
    Effect.gen(function* () {
      const original = globalThis.fetch;
      const calls: Array<string> = [];
      const stubFetch: typeof globalThis.fetch = async (input) => {
        if (typeof input === 'string') {
          calls.push(input);
        } else if (input instanceof URL) {
          calls.push(input.href);
        } else {
          calls.push(input.url);
        }

        return new Response('from global');
      };
      globalThis.fetch = stubFetch;
      try {
        const response = yield* fetchPublicUrl('https://registry.example.com/g').pipe(
          Effect.provide(staticDns),
          Effect.orDie,
        );

        expect(yield* Effect.promise(() => response.text())).toBe('from global');
        expect(calls).toEqual(['https://registry.example.com/g']);
      } finally {
        globalThis.fetch = original;
      }
    }),
  );
});

describe('assertPublicHttpsUrl', () => {
  it.effect('accepts a public HTTPS URL', () =>
    Effect.gen(function* () {
      const exit = yield* assertPublicHttpsUrl(new URL('https://registry.example.com/x')).pipe(
        Effect.provide(staticDns),
        Effect.exit,
      );
      expect(Exit.isSuccess(exit)).toBe(true);
    }),
  );

  it.effect.each([
    [
      'http://registry.example.com/x',
      'Refusing to fetch non-HTTPS URL http://registry.example.com',
    ],
    ['https://registry.internal/x', 'Refusing to fetch non-public host registry.internal'],
    [
      'https://rebind.example.com/x',
      'Refusing to fetch rebind.example.com: it does not resolve only to public addresses',
    ],
  ] as const)('refuses %s with the established text', ([url, message]) =>
    Effect.gen(function* () {
      const error = yield* assertPublicHttpsUrl(new URL(url)).pipe(
        Effect.provide(staticDns),
        Effect.flip,
      );
      expect(error).toBeInstanceOf(UnsafeUrlError);
      expect(error.message).toBe(message);
    }),
  );
});

describe('resolvesToPublicAddresses', () => {
  it.effect('is true only for a non-empty set of public addresses', () =>
    Effect.gen(function* () {
      const answers = [
        yield* resolvesToPublicAddresses('registry.example.com'),
        yield* resolvesToPublicAddresses('rebind.example.com'),
        yield* resolvesToPublicAddresses('unresolvable.example.com'),
        yield* resolvesToPublicAddresses('metadata.example.com'),
      ];
      expect(answers).toEqual([true, false, false, false]);
    }).pipe(Effect.provide(staticDns)),
  );

  it.effect('treats an unparseable address as non-public', () =>
    Effect.gen(function* () {
      expect(yield* resolvesToPublicAddresses('odd.example.com')).toBe(false);
    }).pipe(Effect.provide(PublicDns.layerStatic({ 'odd.example.com': ['not-an-ip'] }))),
  );
});

describe('PublicDns.layerStatic', () => {
  it.effect('answers fixed addresses, an empty set for unknown hosts, or the fallback', () =>
    Effect.gen(function* () {
      const fixed = PublicDns.layerStatic({ 'a.example.com': ['1.1.1.1'] });
      const withFallback = PublicDns.layerStatic({}, ['104.16.0.1']);

      expect(
        yield* PublicDns.use((dns) =>
          Effect.all([dns.resolve('a.example.com'), dns.resolve('b.example.com')], {
            concurrency: 1,
          }),
        ).pipe(Effect.provide(fixed)),
      ).toEqual([['1.1.1.1'], []]);
      expect(
        yield* PublicDns.use((dns) => dns.resolve('anything.example.com')).pipe(
          Effect.provide(withFallback),
        ),
      ).toEqual(['104.16.0.1']);
    }),
  );
});

describe('PublicDns.layerDoh', () => {
  it.effect('queries A and AAAA at the Cloudflare DoH endpoint and merges the answers', () =>
    Effect.gen(function* () {
      const fake = dohFake();
      const addresses = yield* withDoh(fake, (dns) => dns.resolve('Registry.Example.com'));
      expect([...addresses].toSorted()).toEqual(['104.16.0.1', '2606:4700::1111']);
      expect(fake.calls.map((call) => `${call.url.origin}${call.url.pathname}`)).toEqual([
        'https://cloudflare-dns.com/dns-query',
        'https://cloudflare-dns.com/dns-query',
      ]);
      expect(
        fake.calls
          .map((call) => call.url.searchParams.get('type') ?? '')
          .toSorted((left, right) => left.localeCompare(right)),
      ).toEqual(['A', 'AAAA']);
      expect(fake.calls.map((call) => call.url.searchParams.get('name'))).toEqual([
        'registry.example.com',
        'registry.example.com',
      ]);
      expect(new Headers(fake.calls[0]?.init.headers).get('Accept')).toBe('application/dns-json');
    }),
  );

  it.effect('drops records that are neither A nor AAAA but keeps their TTL', () =>
    Effect.gen(function* () {
      const fake = dohFake((_name, type) =>
        Response.json({
          Status: 0,
          Answer:
            type === 'A'
              ? [
                  { type: 5, data: 'alias.example.com.', TTL: 10 },
                  { type: 1, data: '104.16.0.1', TTL: 300 },
                ]
              : [],
        }),
      );
      yield* withDoh(fake, (dns) =>
        Effect.gen(function* () {
          expect(yield* dns.resolve('a.example.com')).toEqual(['104.16.0.1']);
          yield* TestClock.adjust('9 seconds');
          yield* dns.resolve('a.example.com');
          expect(fake.calls).toHaveLength(2);
          yield* TestClock.adjust('2 seconds');
          yield* dns.resolve('a.example.com');
          expect(fake.calls).toHaveLength(4);
        }),
      );
    }),
  );

  it.effect.each([0, 3])('accepts DNS status %s', (status) =>
    Effect.gen(function* () {
      const fake = dohFake(() => Response.json({ Status: status }));
      expect(yield* withDoh(fake, (dns) => dns.resolve('gone.example.com'))).toEqual([]);
    }),
  );

  it.effect.each([2, 5])('fails on DNS status %s', (status) =>
    Effect.gen(function* () {
      const error = yield* withDoh(
        dohFake(() => Response.json({ Status: status })),
        (dns) => dns.resolve('bad.example.com').pipe(Effect.flip),
      );
      expect(error).toBeInstanceOf(DnsLookupError);
      expect(error).toMatchObject({
        hostname: 'bad.example.com',
        reason: 'dns_status',
        message: `DNS lookup for bad.example.com failed with status ${status}`,
      });
    }),
  );

  it.effect('fails when the answer carries no status', () =>
    Effect.gen(function* () {
      const error = yield* withDoh(
        dohFake(() => Response.json({})),
        (dns) => dns.resolve('bad.example.com').pipe(Effect.flip),
      );
      expect(error).toMatchObject({
        reason: 'dns_status',
        message: 'DNS lookup for bad.example.com failed with status undefined',
      });
    }),
  );

  it.effect('fails on a non-2xx HTTP answer', () =>
    Effect.gen(function* () {
      const error = yield* withDoh(
        dohFake(() => new Response('busy', { status: 503 })),
        (dns) => dns.resolve('bad.example.com').pipe(Effect.flip),
      );
      expect(error).toMatchObject({
        hostname: 'bad.example.com',
        reason: 'http_status',
        message: 'DNS lookup for bad.example.com failed with HTTP 503',
      });
    }),
  );

  it.effect('releases the body of a non-2xx answer', () =>
    Effect.gen(function* () {
      let cancelled = 0;
      const fake = dohFake(
        () =>
          new Response(new ReadableStream({ cancel: () => void (cancelled += 1) }), {
            status: 503,
          }),
      );
      yield* withDoh(fake, (dns) => dns.resolve('bad.example.com').pipe(Effect.flip));

      expect(cancelled).toBeGreaterThan(0);
    }),
  );

  it.effect.each([0, -1, -1e308])('does not cache an answer with a TTL of %s', (ttl) =>
    Effect.gen(function* () {
      const fake = dohFake(() =>
        Response.json({ Status: 0, Answer: [{ type: 1, data: '104.16.0.1', TTL: ttl }] }),
      );
      yield* withDoh(fake, (dns) =>
        Effect.gen(function* () {
          yield* dns.resolve('now.example.com');
          yield* TestClock.adjust('1 millis');
          yield* dns.resolve('now.example.com');
        }),
      );

      expect(fake.calls).toHaveLength(4);
    }),
  );

  it.effect('fails with a transport error when the request cannot be made', () =>
    Effect.gen(function* () {
      const error = yield* withDoh(
        dohFake(() => Promise.reject(new TypeError('network down'))),
        (dns) => dns.resolve('bad.example.com').pipe(Effect.flip),
      );
      expect(error).toMatchObject({ hostname: 'bad.example.com', reason: 'transport' });
    }),
  );

  it.effect('fails with a decode error for a body that is not the DoH shape', () =>
    Effect.gen(function* () {
      const notJson = yield* withDoh(
        dohFake(() => new Response('<html>')),
        (dns) => dns.resolve('bad.example.com').pipe(Effect.flip),
      );
      const wrongShape = yield* withDoh(
        dohFake(() => Response.json({ Status: 0, Answer: 'nope' })),
        (dns) => dns.resolve('bad.example.com').pipe(Effect.flip),
      );

      expect(notJson).toMatchObject({ reason: 'decode' });
      expect(wrongShape).toMatchObject({ reason: 'decode' });
    }),
  );

  it.effect('makes no request for a second lookup inside the TTL and queries again after it', () =>
    Effect.gen(function* () {
      const fake = dohFake();
      yield* withDoh(fake, (dns) =>
        Effect.gen(function* () {
          yield* dns.resolve('cached.example.com');
          expect(fake.calls).toHaveLength(2);

          yield* TestClock.adjust('59 seconds');
          yield* dns.resolve('cached.example.com');
          expect(fake.calls).toHaveLength(2);

          yield* TestClock.adjust('2 seconds');
          yield* dns.resolve('cached.example.com');
          expect(fake.calls).toHaveLength(4);
        }),
      );
    }),
  );

  it.effect('caps the cache time at 300 seconds', () =>
    Effect.gen(function* () {
      const fake = dohFake(() =>
        Response.json({ Status: 0, Answer: [{ type: 1, data: '104.16.0.1', TTL: 86_400 }] }),
      );
      yield* withDoh(fake, (dns) =>
        Effect.gen(function* () {
          yield* dns.resolve('long.example.com');
          yield* TestClock.adjust('299 seconds');
          yield* dns.resolve('long.example.com');
          expect(fake.calls).toHaveLength(2);

          yield* TestClock.adjust('2 seconds');
          yield* dns.resolve('long.example.com');
          expect(fake.calls).toHaveLength(4);
        }),
      );
    }),
  );

  it.effect('caches an empty answer for 300 seconds', () =>
    Effect.gen(function* () {
      const fake = dohFake(() => Response.json({ Status: 3 }));
      yield* withDoh(fake, (dns) =>
        Effect.gen(function* () {
          expect(yield* dns.resolve('nx.example.com')).toEqual([]);
          yield* TestClock.adjust('299 seconds');
          yield* dns.resolve('nx.example.com');
          expect(fake.calls).toHaveLength(2);

          yield* TestClock.adjust('2 seconds');
          yield* dns.resolve('nx.example.com');
          expect(fake.calls).toHaveLength(4);
        }),
      );
    }),
  );

  it.effect('does not cache a failed lookup', () =>
    Effect.gen(function* () {
      let failing = true;
      const fake = dohFake((_name, type) => {
        if (failing) {
          return new Response('busy', { status: 503 });
        }

        return Response.json({
          Status: 0,
          Answer: type === 'A' ? [{ type: 1, data: '104.16.0.1', TTL: 60 }] : [],
        });
      });
      yield* withDoh(fake, (dns) =>
        Effect.gen(function* () {
          yield* dns.resolve('flaky.example.com').pipe(Effect.flip);
          failing = false;

          expect(yield* dns.resolve('flaky.example.com')).toEqual(['104.16.0.1']);
        }),
      );
    }),
  );

  it.effect('caches hostnames case-insensitively', () =>
    Effect.gen(function* () {
      const fake = dohFake();
      yield* withDoh(fake, (dns) =>
        Effect.gen(function* () {
          yield* dns.resolve('Mixed.Example.COM');
          yield* dns.resolve('mixed.example.com');
          yield* dns.resolve('MIXED.EXAMPLE.COM');
        }),
      );

      expect(fake.calls).toHaveLength(2);
    }),
  );

  it.effect('does not share a cache between layer builds', () =>
    Effect.gen(function* () {
      const fake = dohFake();
      yield* withDoh(fake, (dns) => dns.resolve('own.example.com'));
      yield* withDoh(fake, (dns) => dns.resolve('own.example.com'));

      expect(fake.calls).toHaveLength(4);
    }),
  );
});

describe('layerPublicHttpClientNoDeps', () => {
  it.effect(
    'honours a manual redirect policy by returning the 3xx answer without following it',
    () => {
      const upstream = fakeFetch(
        () =>
          new Response(null, {
            status: 302,
            headers: { Location: 'https://cdn.example.com/next' },
          }),
      );
      return Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const response = yield* client
          .execute(HttpClientRequest.get('https://registry.example.com/start'))
          .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'manual' }));
        expect(response.status).toBe(302);
        expect(response.headers.location).toBe('https://cdn.example.com/next');
        expect(upstream.calls.map((call) => call.url.href)).toEqual([
          'https://registry.example.com/start',
        ]);
      }).pipe(
        Effect.provide(layerPublicHttpClientNoDeps.pipe(Layer.provide(staticDns))),
        Effect.provideService(PublicFetch, upstream.fetch),
      );
    },
  );

  it.effect('fails on a redirect when the policy is error, and never follows it', () => {
    const upstream = fakeFetch(
      () =>
        new Response(null, { status: 307, headers: { Location: 'https://cdn.example.com/next' } }),
    );
    return Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const exit = yield* Effect.exit(
        client
          .execute(HttpClientRequest.get('https://registry.example.com/start'))
          .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' })),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(upstream.calls).toHaveLength(1);
    }).pipe(
      Effect.provide(layerPublicHttpClientNoDeps.pipe(Layer.provide(staticDns))),
      Effect.provideService(PublicFetch, upstream.fetch),
    );
  });

  it.effect('still follows redirects, checking every hop, without a redirect policy', () => {
    const upstream = fakeFetch((url) =>
      url.hostname === 'registry.example.com'
        ? new Response(null, { status: 302, headers: { Location: 'https://cdn.example.com/next' } })
        : new Response('arrived'),
    );
    return Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.execute(
        HttpClientRequest.get('https://registry.example.com/start'),
      );
      expect(yield* response.text).toBe('arrived');
      expect(upstream.calls.map((call) => call.url.hostname)).toEqual([
        'registry.example.com',
        'cdn.example.com',
      ]);
    }).pipe(
      Effect.provide(layerPublicHttpClientNoDeps.pipe(Layer.provide(staticDns))),
      Effect.provideService(PublicFetch, upstream.fetch),
    );
  });

  it.effect('sends method, headers and body intact', () => {
    const upstream = fakeFetch(() => new Response('pong'));
    return Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.execute(
        HttpClientRequest.post('https://registry.example.com/ping').pipe(
          HttpClientRequest.setHeader('X-Test', 'yes'),
          HttpClientRequest.bodyText('hello', 'text/plain'),
        ),
      );
      expect(yield* response.text).toBe('pong');
      const call = upstream.calls[0];
      expect(call?.init.method).toBe('POST');
      expect(new Headers(call?.init.headers).get('x-test')).toBe('yes');
      expect(yield* Effect.promise(() => bodyOf(call?.init.body))).toBe('hello');
    }).pipe(
      Effect.provide(layerPublicHttpClientNoDeps.pipe(Layer.provide(staticDns))),
      Effect.provideService(PublicFetch, upstream.fetch),
    );
  });

  it.effect(
    'refuses a blocked target with an InvalidUrlError whose cause is the UnsafeUrlError',
    () =>
      Effect.gen(function* () {
        const upstream = fakeFetch(() => new Response('should not be reached'));
        const exit = yield* exitWith(clientRunner.run('https://127.0.0.1/'), upstream);
        const error = failureOf(exit);
        expect(HttpClientError.isHttpClientError(error)).toBe(true);
        const reason = HttpClientError.isHttpClientError(error) ? error.reason : undefined;
        expect(reason?._tag).toBe('InvalidUrlError');
        expect(reason?.cause).toBeInstanceOf(UnsafeUrlError);
        expect(upstream.calls).toHaveLength(0);
      }),
  );

  it.effect('keeps the guard when the caller provides its own FetchHttpClient.Fetch', () =>
    Effect.gen(function* () {
      const bypass = fakeFetch(() => new Response('bypassed'));
      const upstream = fakeFetch(() => new Response('should not be reached'));
      const exit = yield* exitWith(clientRunner.run('https://127.0.0.1/'), upstream).pipe(
        Effect.provideService(FetchHttpClient.Fetch, bypass.fetch),
      );
      expect(findUnsafeUrlError(failureOf(exit))).toBeInstanceOf(UnsafeUrlError);
      expect(bypass.calls).toHaveLength(0);
      expect(upstream.calls).toHaveLength(0);
    }),
  );

  it.effect(
    'keeps the guard when the caller replaces PublicFetch: only the transport changes',
    () =>
      Effect.gen(function* () {
        const replacement = fakeFetch(() => new Response('replacement'));
        const exit = yield* exitWith(
          clientRunner.run('https://127.0.0.1/'),
          fakeFetch(() => new Response('x')),
        ).pipe(Effect.provideService(PublicFetch, replacement.fetch));
        expect(findUnsafeUrlError(failureOf(exit))).toBeInstanceOf(UnsafeUrlError);
        expect(replacement.calls).toHaveLength(0);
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
      Effect.provide(layerPublicHttpClientNoDeps.pipe(Layer.provide(countingDns(lookups)))),
      Effect.provideService(
        PublicFetch,
        fakeFetch(() => new Response('should not be reached')).fetch,
      ),
    );
  });

  // The retry schedule waits on real time, so this one runs on the live clock.
  it.live('re-runs the guard when retryTransient retries a network failure', () => {
    const lookups: Array<string> = [];
    let calls = 0;
    const flaky = fakeFetch(() =>
      ++calls === 1
        ? Promise.reject(new TypeError('network down'))
        : Promise.resolve(new Response('ok')),
    );
    return Effect.gen(function* () {
      const client = (yield* HttpClient.HttpClient).pipe(
        HttpClient.retryTransient({ times: 1, schedule: Schedule.spaced('1 millis') }),
      );
      const response = yield* client.get('https://registry.example.com/');
      expect(yield* response.text).toBe('ok');
      expect(calls).toBe(2);
      expect(lookups).toEqual(['registry.example.com', 'registry.example.com']);
    }).pipe(
      Effect.provide(layerPublicHttpClientNoDeps.pipe(Layer.provide(countingDns(lookups)))),
      Effect.provideService(PublicFetch, flaky.fetch),
    );
  });

  it.effect('fails with an encode error saying streamed and form-data bodies are unsupported', () =>
    Effect.gen(function* () {
      const upstream = fakeFetch(() => new Response('should not be reached'));
      const client = yield* HttpClient.HttpClient;
      const streamed = HttpClientRequest.post('https://registry.example.com/up').pipe(
        HttpClientRequest.setBody(HttpBody.stream(Stream.make(new Uint8Array([1, 2, 3])))),
      );
      const form = HttpClientRequest.post('https://registry.example.com/up').pipe(
        HttpClientRequest.setBody(HttpBody.formData(new FormData())),
      );

      const streamedError = failureOf(yield* Effect.exit(client.execute(streamed)));
      const formError = failureOf(yield* Effect.exit(client.execute(form)));
      for (const error of [streamedError, formError]) {
        expect(error?.reason._tag).toBe('EncodeError');
        expect(error?.reason.description).toMatch(/not support/);
        expect(HttpClient.isTransientError(error)).toBe(false);
      }

      expect(upstream.calls).toHaveLength(0);
    }).pipe(
      Effect.provide(layerPublicHttpClientNoDeps.pipe(Layer.provide(staticDns))),
      Effect.provideService(
        PublicFetch,
        fakeFetch(() => new Response('should not be reached')).fetch,
      ),
    ),
  );

  it.effect('sends raw bodies that can be replayed and refuses a raw stream', () => {
    const upstream = fakeFetch(() => new Response('ok'));
    return Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      yield* client.execute(post(new Blob(['blob'])));
      yield* client.execute(post(new URLSearchParams({ a: '1' })));
      const sent = yield* Effect.forEach(
        upstream.calls,
        (call) => Effect.promise(() => bodyOf(call.init.body)),
        { concurrency: 1 },
      );
      expect(sent).toEqual(['blob', 'a=1']);

      const refused = failureOf(yield* Effect.exit(client.execute(post(new ReadableStream()))));
      expect(refused?.reason._tag).toBe('EncodeError');
      expect(upstream.calls).toHaveLength(2);
    }).pipe(
      Effect.provide(layerPublicHttpClientNoDeps.pipe(Layer.provide(staticDns))),
      Effect.provideService(PublicFetch, upstream.fetch),
    );
  });

  it.effect('does not let retryTransient retry an unsupported request body', () => {
    let attempts = 0;

    return Effect.gen(function* () {
      const client = (yield* HttpClient.HttpClient).pipe(
        HttpClient.transform((effect) =>
          Effect.andThen(
            Effect.sync(() => attempts++),
            effect,
          ),
        ),
        HttpClient.retryTransient({ times: 3 }),
      );
      const form = HttpClientRequest.post('https://registry.example.com/up').pipe(
        HttpClientRequest.setBody(HttpBody.formData(new FormData())),
      );
      const exit = yield* Effect.exit(client.execute(form));
      expect(failureOf(exit)?.reason._tag).toBe('EncodeError');
      expect(attempts).toBe(1);
    }).pipe(
      Effect.provide(layerPublicHttpClientNoDeps.pipe(Layer.provide(staticDns))),
      Effect.provideService(
        PublicFetch,
        fakeFetch(() => new Response('should not be reached')).fetch,
      ),
    );
  });

  it.effect('sends no trace headers to the hosts it calls, even inside a span', () =>
    Effect.gen(function* () {
      const upstream = fakeFetch(() => new Response('ok'));
      const client = yield* HttpClient.HttpClient;
      yield* client
        .get('https://registry.example.com/traced')
        .pipe(Effect.withSpan('caller'), Effect.provideService(PublicFetch, upstream.fetch));

      const headers = new Headers(upstream.calls[0]?.init.headers);
      expect(headers.get('traceparent')).toBeNull();
      expect(headers.get('b3')).toBeNull();
    }).pipe(Effect.provide(layerPublicHttpClientNoDeps.pipe(Layer.provide(staticDns)))),
  );

  it.effect('drops the content-length header and lets fetch compute it', () =>
    Effect.gen(function* () {
      const upstream = fakeFetch(() => new Response('ok'));
      const client = yield* HttpClient.HttpClient;
      yield* client
        .execute(
          HttpClientRequest.post('https://registry.example.com/up').pipe(
            HttpClientRequest.bodyText('abc'),
          ),
        )
        .pipe(Effect.provideService(PublicFetch, upstream.fetch));

      expect(new Headers(upstream.calls[0]?.init.headers).get('content-length')).toBeNull();
    }).pipe(Effect.provide(layerPublicHttpClientNoDeps.pipe(Layer.provide(staticDns)))),
  );
});

import type { HttpClientRequest } from 'effect/http';

import { Cache, Context, Duration, Effect, Exit, Layer, Option, Schema } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientResponse } from 'effect/http';

import { sanitizeFetchCause } from './fetch-error.ts';
import { isPublicHostname } from './hostname.ts';
import { isPublicIpAddress, parseIpAddress } from './ip.ts';
import { redirectRequestInit, redirectStatuses } from './redirects.ts';

/**
 * A DNS-over-HTTPS lookup failed. Lookups fail closed: the guarded request is not made, and the
 * failure is not cached.
 */
export class DnsLookupError extends Schema.TaggedError<DnsLookupError>()('DnsLookupError', {
  /**
   * Hostname that was being resolved.
   */
  hostname: Schema.String,

  /**
   * `transport`: the DoH request failed; `http_status`: non-2xx answer; `dns_status`: a DNS status
   * other than NOERROR or NXDOMAIN; `decode`: the answer was not a DNS JSON body.
   */
  reason: Schema.Literals(['transport', 'http_status', 'dns_status', 'decode']),

  /**
   * Human-readable failure text; it names the hostname only.
   */
  message: Schema.String,
}) {}

/**
 * A URL, or a redirect target, was refused by the public-URL guard. The message names the origin or
 * hostname, never the path or query, which can carry secrets.
 */
export class UnsafeUrlError extends Schema.TaggedError<UnsafeUrlError>()('UnsafeUrlError', {
  /**
   * `non_https`: not an HTTPS URL; `non_public_host`: the hostname is not a public DNS name;
   * `non_public_address`: it does not resolve only to public addresses; `too_many_redirects`: the
   * redirect budget ran out.
   */
  reason: Schema.Literals([
    'non_https',
    'non_public_host',
    'non_public_address',
    'too_many_redirects',
  ]),

  /**
   * Human-readable refusal text.
   */
  message: Schema.String,
}) {}

/**
 * The guard allowed a request but it failed: a network error, an abort, or an unusable redirect
 * location.
 */
export class PublicFetchError extends Schema.TaggedError<PublicFetchError>()('PublicFetchError', {
  /**
   * Origin that was being requested (`''` when the input URL itself was invalid).
   */
  origin: Schema.String,

  /**
   * Error raised by `fetch`.
   */
  cause: Schema.Defect(),
}) {
  /**
   * Names the origin only, so the text is safe to log.
   */
  override get message(): string {
    return `Request to ${this.origin} failed`;
  }
}

/**
 * The `fetch` used for guarded requests and DNS-over-HTTPS lookups.
 *
 * It looks up `globalThis.fetch` on every call, so specs that stub the global after the first
 * request are honoured. Providing another value swaps the transport only; the guard runs before
 * every call whatever `fetch` is used.
 */
export const PublicFetch: Context.Reference<typeof fetch> = Context.Reference<typeof fetch>(
  '@tarlane/net/PublicFetch',
  {
    defaultValue: () => (input, init) => globalThis.fetch(input, init),
  },
);

/**
 * Resolves hostnames to IP addresses for the public-URL guard.
 */
export class PublicDns extends Context.Service<
  PublicDns,
  {
    /**
     * Addresses (A and AAAA) the hostname currently points at; empty when it does not resolve.
     */
    resolve: (hostname: string) => Effect.Effect<ReadonlyArray<string>, DnsLookupError>;
  }
>()('@tarlane/net/PublicDns') {
  /**
   * Cloudflare DNS-over-HTTPS with a TTL cache owned by the layer. A resolution is cached for the
   * shortest record TTL, at most five minutes; failures are never cached.
   */
  static readonly layerDoh: Layer.Layer<PublicDns> = Layer.effect(
    PublicDns,
    Effect.gen(function* () {
      const cache = yield* Cache.makeWith(lookupAddresses, {
        capacity: DOH_CACHE_CAPACITY,
        timeToLive: (exit) =>
          Exit.isSuccess(exit) ? Duration.seconds(exit.value.ttlSeconds) : Duration.zero,
      });

      return PublicDns.of({
        resolve: (hostname) =>
          Effect.map(
            Cache.get(cache, hostname.toLowerCase()),
            (resolution) => resolution.addresses,
          ),
      });
    }),
  );

  /**
   * Fixed answers for tests. Hostnames that are not listed resolve to `fallback`, which defaults to
   * no addresses (so the guard refuses them).
   */
  static layerStatic(
    addresses: Readonly<Record<string, ReadonlyArray<string>>>,
    fallback: ReadonlyArray<string> = [],
  ): Layer.Layer<PublicDns> {
    return Layer.succeed(
      PublicDns,
      PublicDns.of({
        resolve: (hostname) => Effect.succeed(addresses[hostname.toLowerCase()] ?? fallback),
      }),
    );
  }
}

/**
 * DNS-over-HTTPS JSON endpoint used to resolve hostnames from Workers.
 */
const DOH_ENDPOINT = 'https://cloudflare-dns.com/dns-query';

/**
 * DNS record types queried for a hostname: A and AAAA.
 */
const ADDRESS_RECORD_TYPES = [
  { name: 'A', code: 1 },
  { name: 'AAAA', code: 28 },
] as const;

/**
 * Upper bound for caching a resolution, regardless of the record TTL.
 */
const MAX_CACHE_SECONDS = 300;

/**
 * Hostnames kept in one DoH cache.
 */
const DOH_CACHE_CAPACITY = 1024;

/**
 * DNS response status for a successful lookup (NOERROR).
 */
const DNS_STATUS_NOERROR = 0;

/**
 * DNS response status for a name that does not exist (NXDOMAIN).
 */
const DNS_STATUS_NXDOMAIN = 3;

/**
 * Redirects followed before a request is refused.
 */
const DEFAULT_MAX_REDIRECTS = 5;

/**
 * Shape of a DNS JSON answer. `Status` is optional so that a missing status is reported as a DNS
 * status failure rather than a decode error.
 */
const DohAnswer = Schema.Struct({
  /**
   * DNS response code (e.g. 0 for NOERROR, 3 for NXDOMAIN).
   */
  Status: Schema.optional(Schema.Finite),

  /**
   * Resource records returned by the DNS-over-HTTPS resolver.
   */
  Answer: Schema.optional(
    Schema.Array(
      Schema.Struct({
        /**
         * Numeric DNS RR type code (1 for A, 28 for AAAA).
         */
        type: Schema.Finite,

        /**
         * Record value, such as an IPv4 or IPv6 address literal.
         */
        data: Schema.String,

        /**
         * Record time-to-live in seconds.
         */
        TTL: Schema.Finite,
      }),
    ),
  ),
});

/**
 * Decoder for DNS JSON answers.
 */
const decodeDohAnswer = Schema.decodeUnknownEffect(DohAnswer);

/**
 * Text of an unknown thrown value, for DNS failure messages.
 */
function describeFailure(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Cancels a response body that will not be read, so the connection is released.
 */
const discardBody = Effect.fnUntraced(function* (response: Response) {
  yield* Effect.promise(() =>
    (response.body?.cancel() ?? Promise.resolve()).catch(() => undefined),
  );
});

/**
 * Queries one record type for a hostname over DoH.
 */
const queryDoh = Effect.fnUntraced(function* (hostname: string, type: string) {
  const fetch = yield* PublicFetch;
  const url = new URL(DOH_ENDPOINT);
  url.searchParams.set('name', hostname);
  url.searchParams.set('type', type);

  const response = yield* Effect.tryPromise({
    try: (signal) => fetch(url, { headers: { Accept: 'application/dns-json' }, signal }),
    catch: (cause) =>
      new DnsLookupError({
        hostname,
        reason: 'transport',
        message: `DNS lookup for ${hostname} failed: ${describeFailure(cause)}`,
      }),
  });
  if (!response.ok) {
    yield* discardBody(response);
    return yield* new DnsLookupError({
      hostname,
      reason: 'http_status',
      message: `DNS lookup for ${hostname} failed with HTTP ${response.status}`,
    });
  }

  /**
   * Failure for a body that cannot be read or decoded.
   */
  const unreadable = () =>
    new DnsLookupError({
      hostname,
      reason: 'decode',
      message: `DNS lookup for ${hostname} returned an unreadable answer`,
    });
  const json = yield* Effect.tryPromise({ try: () => response.json(), catch: unreadable });
  const body = yield* decodeDohAnswer(json).pipe(Effect.mapError(unreadable));
  if (body.Status !== DNS_STATUS_NOERROR && body.Status !== DNS_STATUS_NXDOMAIN) {
    return yield* new DnsLookupError({
      hostname,
      reason: 'dns_status',
      message: `DNS lookup for ${hostname} failed with status ${String(body.Status)}`,
    });
  }

  return body.Answer ?? [];
});

/**
 * Resolves A and AAAA records and works out how long the result may be cached: the shortest TTL of
 * any returned record, capped at five minutes (an empty answer is cached for the full five
 * minutes).
 */
const lookupAddresses = Effect.fnUntraced(function* (hostname: string) {
  const answers = (yield* Effect.all(
    ADDRESS_RECORD_TYPES.map((recordType) => queryDoh(hostname, recordType.name)),
    { concurrency: ADDRESS_RECORD_TYPES.length },
  )).flat();
  const addresses = answers
    .filter((answer) => ADDRESS_RECORD_TYPES.some((recordType) => recordType.code === answer.type))
    .map((answer) => answer.data);
  // A negative TTL counts as zero (RFC 2181, section 8).
  const ttlSeconds = Math.max(
    0,
    Math.min(MAX_CACHE_SECONDS, ...answers.map((answer) => answer.TTL)),
  );
  return { addresses, ttlSeconds };
});

/**
 * Whether a hostname resolves, and only resolves, to public IP addresses. An empty answer is not
 * public.
 */
export const resolvesToPublicAddresses = Effect.fnUntraced(function* (hostname: string) {
  const dns = yield* PublicDns;
  const addresses = yield* dns.resolve(hostname);
  return (
    addresses.length > 0 &&
    addresses.every((address) => {
      const parsed = parseIpAddress(address);
      return parsed !== null && isPublicIpAddress(parsed);
    })
  );
});

/**
 * Fails unless a URL is HTTPS on a public hostname that resolves only to public addresses. Checks
 * run in that order, and the DNS lookup only happens once the first two pass.
 */
export const assertPublicHttpsUrl = Effect.fnUntraced(function* (url: URL) {
  if (url.protocol !== 'https:') {
    return yield* new UnsafeUrlError({
      reason: 'non_https',
      message: `Refusing to fetch non-HTTPS URL ${url.origin}`,
    });
  }

  if (!isPublicHostname(url.hostname)) {
    return yield* new UnsafeUrlError({
      reason: 'non_public_host',
      message: `Refusing to fetch non-public host ${url.hostname}`,
    });
  }

  if (!(yield* resolvesToPublicAddresses(url.hostname))) {
    return yield* new UnsafeUrlError({
      reason: 'non_public_address',
      message: `Refusing to fetch ${url.hostname}: it does not resolve only to public addresses`,
    });
  }

  return undefined;
});

/**
 * Fetches a URL while blocking server-side request forgery.
 *
 * The initial URL and every redirect target must be HTTPS on a public hostname that resolves only
 * to public addresses; each is checked before it is requested. The runtime never follows a redirect
 * itself (`redirect: 'manual'` on every hop). The runtime performs its own DNS lookup when
 * connecting, so this narrows but cannot fully close DNS rebinding; Workers egress additionally
 * cannot reach private networks.
 *
 * Followed redirects behave like browser fetch: 301/302/303 turn other methods into a bodyless GET,
 * and a hop to another origin drops credentials and other non-safelisted headers. Pass `redirect:
 * 'manual'` to receive the redirect response itself, or `redirect: 'error'` to fail on it.
 * Interrupting the fiber aborts the request in flight; a caller `init.signal` aborts it too.
 */
export const fetchPublicUrl = Effect.fn('PublicFetch.fetchPublicUrl')(function* (
  input: URL | string,
  init: RequestInit = {},
  options: { readonly maxRedirects?: number } = {},
) {
  const { maxRedirects = DEFAULT_MAX_REDIRECTS } = options;
  const fetch = yield* PublicFetch;
  const initial = yield* Effect.try({
    try: () => new URL(input),
    // The thrown error carries the input string, which may hold a secret, so it is not kept.
    catch: () => new PublicFetchError({ origin: '', cause: new TypeError('Invalid URL') }),
  });
  yield* Effect.annotateCurrentSpan('origin', initial.origin);

  let url = initial;
  let requestInit = init;
  for (let redirects = 0; ; redirects++) {
    yield* assertPublicHttpsUrl(url);
    const target = url;
    const hop = requestInit;
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        fetch(target, {
          ...hop,
          redirect: 'manual',
          signal:
            hop.signal === undefined || hop.signal === null
              ? signal
              : AbortSignal.any([hop.signal, signal]),
        }),
      // The raw fetch error may embed the full URL (including secret paths or query parameters).
      catch: (cause) =>
        new PublicFetchError({
          origin: target.origin,
          cause: sanitizeFetchCause(cause, target.origin),
        }),
    });
    if (init.redirect === 'error' && redirectStatuses.has(response.status)) {
      yield* discardBody(response);
      return yield* new PublicFetchError({
        origin: target.origin,
        cause: new TypeError(`Refusing a ${response.status} redirect`),
      });
    }

    const location = response.headers.get('Location');
    if (init.redirect === 'manual' || !redirectStatuses.has(response.status) || location === null) {
      return response;
    }

    // The redirect body is never read; cancel it so the connection is released.
    yield* discardBody(response);
    if (redirects >= maxRedirects) {
      return yield* new UnsafeUrlError({
        reason: 'too_many_redirects',
        message: `Too many redirects fetching ${initial.origin}`,
      });
    }

    const next = yield* Effect.try({
      try: () => new URL(location, target),
      // The location may carry a secret, so it is not kept.
      catch: () =>
        new PublicFetchError({
          origin: target.origin,
          cause: new TypeError('Invalid redirect location'),
        }),
    });
    requestInit = redirectRequestInit(hop, response.status, target, next);
    url = next;
  }
});

/**
 * Fails the request with an encode error that says why the body cannot be sent.
 *
 * It is an `EncodeError`, as `FetchHttpClient` uses for unsupported stream bodies, not a
 * `TransportError`: the failure is deterministic, so `HttpClient.retryTransient` must not retry
 * it.
 */
function unsupportedBody(request: HttpClientRequest.HttpClientRequest, kind: string) {
  return new HttpClientError.HttpClientError({
    reason: new HttpClientError.EncodeError({
      request,
      description: `The public HTTP client does not support ${kind} request bodies`,
    }),
  });
}

/**
 * Type guard checking whether a raw Effect request body value is a replayable Fetch `BodyInit`.
 */
function isReplayableBodyInit(value: unknown): value is NonNullable<RequestInit['body']> {
  return (
    typeof value === 'string' ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    value instanceof Blob ||
    value instanceof URLSearchParams
  );
}

/**
 * Converts a client request to the `RequestInit` handed to the guard.
 *
 * Supports empty, byte and text bodies. Streamed and form-data bodies cannot be replayed on a
 * 307/308 redirect, so they fail instead of being dropped.
 */
function requestInitOf(
  request: HttpClientRequest.HttpClientRequest,
  signal: AbortSignal,
): Effect.Effect<RequestInit, HttpClientError.HttpClientError> {
  const headers = new Headers(request.headers);
  // `fetch` computes the length of the body it sends.
  headers.delete('content-length');

  const init: RequestInit = { method: request.method, headers, signal };
  switch (request.body._tag) {
    case 'Empty':
      return Effect.succeed(init);
    case 'Raw':
      if (request.body.body instanceof ReadableStream) {
        return Effect.fail(unsupportedBody(request, 'streamed'));
      }

      if (!isReplayableBodyInit(request.body.body)) {
        return Effect.fail(unsupportedBody(request, 'raw'));
      }

      return Effect.succeed({ ...init, body: request.body.body });
    case 'Uint8Array':
      return Effect.succeed({
        ...init,
        body: new Uint8Array(request.body.body),
      });
    case 'FormData':
      return Effect.fail(unsupportedBody(request, 'form-data'));
    case 'Stream':
      return Effect.fail(unsupportedBody(request, 'streamed'));
    default:
      return Effect.fail(unsupportedBody(request, 'unknown'));
  }
}

/**
 * Stops a client from adding `traceparent` and `b3` headers to its requests.
 *
 * Third-party URLs can carry grants, signed redirects and OAuth state. Suppress automatic
 * URL-bearing client spans as well as propagation. The surrounding named operation still has its
 * own span. Used by the guarded client and by the plain client for fixed third-party APIs in
 * `@tarlane/net/client`.
 */
export function withoutTracePropagation(client: HttpClient.HttpClient): HttpClient.HttpClient {
  return HttpClient.transform(client, (effect) =>
    effect.pipe(
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    ),
  );
}

/**
 * An `HttpClient` whose every request and redirect hop passes the public-URL guard, built on
 * {@link fetchPublicUrl}. It needs a {@link PublicDns}; `layerPublicHttpClient` in
 * `@tarlane/net/client` is the same client with DNS-over-HTTPS supplied.
 *
 * A refusal fails with an `InvalidUrlError` whose cause is the {@link UnsafeUrlError}, so
 * `HttpClient.retryTransient` never retries it. DNS and network failures are `TransportError`s,
 * which are retried and run the guard again. The client does not use `FetchHttpClient`, so an
 * ambient `FetchHttpClient.Fetch` cannot replace the guarded transport. Streamed and form-data
 * request bodies are not supported (an `EncodeError`, never retried). Trace headers are not sent.
 */
export const layerPublicHttpClientNoDeps: Layer.Layer<HttpClient.HttpClient, never, PublicDns> =
  Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const dns = yield* PublicDns;

      return withoutTracePropagation(
        HttpClient.make(
          Effect.fnUntraced(function* (request, url, signal) {
            // The caller's redirect policy (`FetchHttpClient.RequestInit`, as the
            // plain fetch client reads it) stays in force: `manual` returns the
            // 3xx answer and `error` fails on it, and neither follows a hop.
            // Without a policy, hops are followed with a guard check on each.
            const redirect = Option.getOrUndefined(
              yield* Effect.serviceOption(FetchHttpClient.RequestInit),
            )?.redirect;
            const init: RequestInit = {
              ...(yield* requestInitOf(request, signal)),
            };
            if (redirect === 'manual' || redirect === 'error') {
              init.redirect = redirect;
            }

            const response = yield* fetchPublicUrl(url, init).pipe(
              Effect.provideService(PublicDns, dns),
              Effect.mapError(
                (error) =>
                  new HttpClientError.HttpClientError({
                    reason:
                      error._tag === 'UnsafeUrlError'
                        ? new HttpClientError.InvalidUrlError({
                            request,
                            cause: error,
                            description: error.message,
                          })
                        : new HttpClientError.TransportError({
                            request,
                            cause: error,
                            description: error.message,
                          }),
                  }),
              ),
            );
            return HttpClientResponse.fromWeb(request, response);
          }),
        ),
      );
    }),
  );

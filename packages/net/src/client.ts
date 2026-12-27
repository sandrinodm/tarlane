import { Effect, Layer, Predicate, Schema } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';

import {
  DnsLookupError,
  layerPublicHttpClientNoDeps,
  PublicDns,
  UnsafeUrlError,
  withoutTracePropagation,
} from './effect.ts';

/**
 * `fetch` that looks up `globalThis.fetch` on every call and hands it URLs as strings (the Effect
 * client passes `URL` objects), as the Promise code did.
 *
 * `FetchHttpClient.Fetch` caches its default (`globalThis.fetch`) after the first request, so a
 * test that stubs the global later would not be seen.
 */
const lateBindingFetch: typeof globalThis.fetch = (input, init) =>
  globalThis.fetch(input instanceof URL ? input.href : input, init);

/**
 * Plain `HttpClient` over the platform `fetch`, for hosts the registry trusts
 * (`api.cloudflare.com`, `api.github.com`, `gitlab.com`). No SSRF guard: use
 * `layerPublicHttpClient` for any host that is not fixed in the code. No trace headers
 * (`traceparent`, `b3`) are sent to these hosts.
 *
 * `fetch` is resolved at call time, so specs that stub the global are honoured.
 */
export const layerHttpClient: Layer.Layer<HttpClient.HttpClient> = Layer.effect(
  HttpClient.HttpClient,
  Effect.gen(function* () {
    return withoutTracePropagation(yield* HttpClient.HttpClient);
  }),
).pipe(
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(Layer.succeed(FetchHttpClient.Fetch, lateBindingFetch)),
);

/**
 * Options for {@link layerPublicHttpClientWith}.
 */
export type PublicHttpClientOptions = {
  /**
   * Hostname resolver used for the DNS check, for example a stub in tests. Defaults to Cloudflare
   * DNS-over-HTTPS. A rejection fails the request closed with a `DnsLookupError`.
   */
  resolve?: ((hostname: string) => Promise<ReadonlyArray<string>>) | undefined;
};

/**
 * Builds an `HttpClient` layer whose requests are checked by the SSRF guard of
 * `@tarlane/net/effect`, with the given options.
 *
 * The guard runs in the client itself, before every request and redirect hop, and the client never
 * uses `FetchHttpClient`, so an ambient `FetchHttpClient.Fetch` cannot replace it. Callers add
 * `HttpClient.retryTransient` and `Effect.timeout` per use; the layer sets no retry or timeout
 * defaults.
 */
export function layerPublicHttpClientWith(
  options: PublicHttpClientOptions,
): Layer.Layer<HttpClient.HttpClient> {
  const { resolve } = options;
  const dns =
    resolve === undefined
      ? PublicDns.layerDoh
      : Layer.succeed(
          PublicDns,
          PublicDns.of({
            resolve: (hostname) =>
              Effect.tryPromise({
                try: () => resolve(hostname),
                catch: (cause) =>
                  new DnsLookupError({
                    hostname,
                    reason: 'transport',
                    message: `DNS lookup for ${hostname} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
                  }),
              }),
          }),
        );
  return layerPublicHttpClientNoDeps.pipe(Layer.provide(dns));
}

/**
 * HttpClient for calls to hosts the registry does not control.
 *
 * Every request is resolved and fetched through the guard of `@tarlane/net/effect`, so private,
 * loopback and link-local targets and non-HTTPS URLs are rejected, including after redirects. A
 * blocked target fails the request with an `InvalidUrlError` reason whose cause is the
 * `UnsafeUrlError`, so `HttpClient.retryTransient` does not retry it; use `isUnsafeUrlFailure` to
 * tell it from a network failure.
 */
export const layerPublicHttpClient: Layer.Layer<HttpClient.HttpClient> = layerPublicHttpClientWith(
  {},
);

/**
 * Whether a failure, or anything in its `cause` or `reason` chain, is an `UnsafeUrlError` raised by
 * the outbound SSRF guard.
 */
export function isUnsafeUrlFailure(error: unknown): boolean {
  return findUnsafeUrlError(error) !== undefined;
}

/**
 * Finds the first `UnsafeUrlError` in a failure or its `cause` and `reason` chain.
 */
export function findUnsafeUrlError(error: unknown): UnsafeUrlError | undefined {
  const seen = new Set<unknown>();
  let pending: Array<unknown> = [error];
  while (pending.length > 0) {
    const next: Array<unknown> = [];
    for (const candidate of pending) {
      if (Schema.is(UnsafeUrlError)(candidate)) {
        return candidate;
      }

      if (!Predicate.isObject(candidate) || seen.has(candidate)) {
        continue;
      }

      seen.add(candidate);
      next.push(
        Predicate.hasProperty(candidate, 'cause') ? candidate.cause : undefined,
        Predicate.hasProperty(candidate, 'reason') ? candidate.reason : undefined,
      );
    }

    pending = next;
  }

  return undefined;
}

import type { WorkloadProviderId } from '@tarlane/trusted-publishing';

import { layerHttpClient } from '@tarlane/net/client';
import { withoutTracePropagation } from '@tarlane/net/effect';
import { detectWorkloadProviderByIssuer } from '@tarlane/trusted-publishing';
import { Context, Duration, Effect, Layer, Option, Stream } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientResponse } from 'effect/http';

import {
  BoundedTextBuffer,
  OIDC_DOCUMENT_MAX_BYTES,
  readTextWithLimit,
  UpstreamBodyTooLarge,
  UpstreamError,
} from '../upstreams/http.ts';

/**
 * The lowest status code of the 2xx range, as `Response.ok` defines it.
 */
const HTTP_SUCCESS_MIN_STATUS = 200;

/**
 * The first status code past the 2xx range, as `Response.ok` defines it.
 */
const HTTP_SUCCESS_MAX_STATUS_EXCLUSIVE = 300;

/**
 * Plain `HttpClient` for the fixed OIDC issuer hosts, which skips DNS-over-HTTPS and the
 * private-address guard. Only {@link fetchTrustedIssuerText} uses it, and that checks every URL
 * against one fixed host first. Trace propagation is always off.
 */
export class TrustedIssuerHttp extends Context.Service<TrustedIssuerHttp, HttpClient.HttpClient>()(
  '@tarlane/npm-registry/TrustedIssuerHttp',
) {
  /**
   * Builds the service from an `HttpClient` layer with trace propagation removed.
   */
  private static fromClient(
    client: Layer.Layer<HttpClient.HttpClient>,
  ): Layer.Layer<TrustedIssuerHttp> {
    return Layer.effect(
      TrustedIssuerHttp,
      Effect.gen(function* () {
        return TrustedIssuerHttp.of(withoutTracePropagation(yield* HttpClient.HttpClient));
      }),
    ).pipe(Layer.provide(client));
  }

  /**
   * Live layer over the platform `fetch` (`layerHttpClient`).
   */
  static readonly layer: Layer.Layer<TrustedIssuerHttp> =
    TrustedIssuerHttp.fromClient(layerHttpClient);

  /**
   * Spec layer: the production fetch client over the given `fetch`, so the request options
   * (`redirect`, headers) the transport receives stay observable.
   */
  static layerTest(fetch: typeof globalThis.fetch): Layer.Layer<TrustedIssuerHttp> {
    return TrustedIssuerHttp.fromClient(
      FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))),
    );
  }
}

/**
 * Reads a document from a fixed issuer host without DNS-over-HTTPS. HTTPS, exact host equality, no
 * userinfo and the default port are required on every call, including discovery-derived URLs.
 * Redirects and other non-2xx answers return null; transport, timeout and byte-limit failures use
 * UpstreamError.
 *
 * Works on any `HttpClient` backend. A fetch-backed response is read and cancelled through its Web
 * body; any other response is read from its byte stream with the same limit. Fetch backends get
 * `redirect: 'manual'`; other backends must not follow redirects themselves, and a 3xx they return
 * is refused like any other non-2xx answer.
 */
export const fetchTrustedIssuerText = Effect.fn('OidcKeys.fetchTrustedIssuerText')(function* (
  client: HttpClient.HttpClient,
  allowedHost: string,
  url: string,
  timeoutMs: number,
) {
  if (!isTrustedIssuerUrl(allowedHost, url)) {
    return null;
  }

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const signal = yield* Effect.abortSignal;
      const result = yield* HttpClient.withScope(client).get(url, {
        headers: { Accept: 'application/json' },
      });
      const response = HttpClientResponse.toWeb(result);
      if (Option.isNone(response)) {
        return isSuccessStatus(result.status)
          ? yield* readStreamWithLimit(result, OIDC_DOCUMENT_MAX_BYTES)
          : null;
      }

      if (!response.value.ok) {
        yield* Effect.promise(() =>
          (response.value.body?.cancel() ?? Promise.resolve()).catch(() => undefined),
        );
        return null;
      }

      return yield* Effect.tryPromise({
        try: () => readTextWithLimit(response.value, OIDC_DOCUMENT_MAX_BYTES, signal),
        catch: (cause) => new UpstreamError({ origin: `https://${allowedHost}`, cause }),
      });
    }),
  ).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'manual' }),
    Effect.timeout(Duration.millis(timeoutMs)),
    Effect.mapError((cause) => new UpstreamError({ origin: `https://${allowedHost}`, cause })),
  );
});

/**
 * Whether a status is a 2xx answer, as `Response.ok` defines it.
 */
function isSuccessStatus(status: number): boolean {
  return status >= HTTP_SUCCESS_MIN_STATUS && status < HTTP_SUCCESS_MAX_STATUS_EXCLUSIVE;
}

/**
 * Reads a response body of a non-fetch backend as UTF-8 text, refusing a declared or streamed body
 * over `maxBytes`. Failing the stream stops the read; the request scope then aborts the transport.
 */
const readStreamWithLimit = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
  maxBytes: number,
) {
  const declared = Number(response.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    return yield* new UpstreamBodyTooLarge({ maxBytes });
  }

  const body = yield* Stream.runFoldEffect(
    response.stream,
    () => new BoundedTextBuffer(maxBytes, { expectedBytes: declared }),
    (acc, chunk) =>
      acc.append(chunk) ? Effect.succeed(acc) : Effect.fail(new UpstreamBodyTooLarge({ maxBytes })),
  );
  return body.text();
});

/**
 * Checks a derived issuer URL without DNS; malformed or off-host URLs return false.
 */
export function isTrustedIssuerUrl(allowedHost: string, url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      parsed.host.toLowerCase() === allowedHost &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.port === ''
    );
  } catch {
    return false;
  }
}

/**
 * The one issuer host each provider adapter accepts, keyed by adapter id. Issuers on these hosts
 * skip DNS-over-HTTPS and the private-address guard.
 *
 * Every entry must be a host fixed in the adapter's code. Never add a host that comes from user,
 * workload or deployment configuration (for example a self-hosted GitLab): such an issuer must keep
 * the guarded `UpstreamHttp` path. `trusted-issuer-hosts.spec.ts` ties this table to the adapters.
 */
export const TRUSTED_ISSUER_HOSTS: Readonly<Record<WorkloadProviderId, string>> = Object.freeze({
  github: 'token.actions.githubusercontent.com',
  gitlab: 'gitlab.com',
  circleci: 'oidc.circleci.com',
  vercel: 'oidc.vercel.com',
});

/**
 * The fixed host of a recognized provider issuer, or null. Only an issuer whose adapter matches it
 * and whose host is that adapter's entry in {@link TRUSTED_ISSUER_HOSTS} may opt out of the public
 * DNS guard.
 */
export function trustedIssuerHost(issuer: string): string | null {
  const provider = detectWorkloadProviderByIssuer(issuer);
  if (provider === null) {
    return null;
  }

  // Every adapter matches only absolute HTTPS URLs, so the issuer parses.
  const host = new URL(issuer).host.toLowerCase();
  return TRUSTED_ISSUER_HOSTS[provider.id] === host ? host : null;
}

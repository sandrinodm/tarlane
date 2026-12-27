import type { HttpClient } from 'effect/http';

import { Cause, Duration, Effect, Schema } from 'effect';

import { OIDC_DOCUMENT_MAX_BYTES, UpstreamHttp } from '../upstreams/http.ts';
import { fetchTrustedIssuerText, trustedIssuerHost } from './trusted-issuer.ts';

/**
 * The fetch hook specs inject in place of the network: it receives the document URL and an abort
 * signal.
 */
export type JwksFetch = (input: string, init?: { signal?: AbortSignal }) => Promise<Response>;

/**
 * Timeout for provider discovery and JWKS fetches.
 */
const OIDC_FETCH_TIMEOUT_MS = 2000;

/**
 * Internal transport or decode error while loading an OIDC discovery or JWKS document.
 */
class OidcDocumentFetchError extends Schema.TaggedError<OidcDocumentFetchError>()(
  'OidcDocumentFetchError',
  {
    /**
     * Underlying transport, timeout, URL, or JSON decode failure.
     */
    cause: Schema.Defect(),
  },
) {}

/**
 * Parses JSON text into a typed JSON value.
 */
export const decodeJsonText = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));

/**
 * Fetches a provider JSON document, or null when it cannot be had.
 *
 * Fixed provider hosts use the trusted issuer client with exact host checks; unknown issuer hosts
 * retain the full public-address guard. Failures are logged and answered with null: a JWKS outage
 * otherwise looks exactly like an unknown signing key.
 */
export const fetchOidcJson = Effect.fnUntraced(function* (
  fetchJwks: JwksFetch | undefined,
  url: string,
  issuer: string,
  trustedClient: HttpClient.HttpClient,
) {
  const host = trustedIssuerHost(issuer);
  let document: Effect.Effect<Schema.Json | null, OidcDocumentFetchError, UpstreamHttp>;
  if (fetchJwks !== undefined) {
    document = fetchInjectedJson(fetchJwks, url);
  } else if (host !== null) {
    document = fetchTrustedIssuerText(trustedClient, host, url, OIDC_FETCH_TIMEOUT_MS).pipe(
      Effect.flatMap((text) => (text === null ? Effect.succeed(null) : decodeJsonText(text))),
      Effect.mapError((cause) => new OidcDocumentFetchError({ cause })),
    );
  } else {
    document = fetchGuardedJson(url);
  }

  return yield* document.pipe(
    Effect.tapError((error) =>
      Effect.logWarning('oidc json fetch failed', Cause.fail(error)).pipe(
        Effect.annotateLogs({ event: 'npm.oidc.fetch_failed', url }),
      ),
    ),
    Effect.orElseSucceed(() => null),
  );
});

/**
 * Fetches and parses a JSON document through the guarded `UpstreamHttp`; non-2xx answers are null.
 */
const fetchGuardedJson = Effect.fnUntraced(function* (url: string) {
  const http = yield* UpstreamHttp;
  const parsed = yield* Effect.try({
    try: () => new URL(url),
    catch: (cause) => new OidcDocumentFetchError({ cause }),
  });
  const { text } = yield* http
    .fetchText(
      parsed,
      { headers: { Accept: 'application/json' }, redirect: 'manual' },
      OIDC_FETCH_TIMEOUT_MS,
      OIDC_DOCUMENT_MAX_BYTES,
    )
    .pipe(Effect.mapError((cause) => new OidcDocumentFetchError({ cause })));
  if (text === null) {
    return null;
  }

  return yield* decodeJsonText(text).pipe(
    Effect.mapError((cause) => new OidcDocumentFetchError({ cause })),
  );
});

/**
 * Fetches and parses a JSON document with an injected fetch implementation; non-2xx answers are
 * null.
 */
function fetchInjectedJson(
  fetchJwks: JwksFetch,
  url: string,
): Effect.Effect<Schema.Json | null, OidcDocumentFetchError> {
  return Effect.tryPromise({
    try: async (signal) => {
      const response = await fetchJwks(url, { signal });
      return response.ok ? response.text() : null;
    },
    catch: (cause) => new OidcDocumentFetchError({ cause }),
  }).pipe(
    Effect.timeout(Duration.millis(OIDC_FETCH_TIMEOUT_MS)),
    Effect.flatMap((text) => (text === null ? Effect.succeed(null) : decodeJsonText(text))),
    Effect.mapError((cause) => new OidcDocumentFetchError({ cause })),
  );
}

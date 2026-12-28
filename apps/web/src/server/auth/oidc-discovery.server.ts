import { Clock, Context, Effect, Layer, Ref } from 'effect';
import * as oauth from 'oauth4webapi';

import type { OidcProviderConfig } from './oidc.server.ts';

import { withBoundedEntry } from './bounded-cache.server.ts';
import { sanitizeErrorCause } from './error-cause.server.ts';
import { IssuerHttp, isTrustedIssuerUrl } from './issuer-http.server.ts';
import { LoginError } from './login-error.server.ts';

/**
 * How long discovery metadata is reused within one isolate.
 */
const DISCOVERY_TTL_MS = 60 * 60 * 1000;

/**
 * How long a failed discovery is remembered for callers that ask for it.
 */
const DISCOVERY_FAILURE_TTL_MS = 10_000;

/**
 * Upper bound for every outbound request to the identity provider.
 */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Google OIDC issuer identifier used for cached Google discovery.
 */
const GOOGLE_ISSUER_URL = 'https://accounts.google.com';

/**
 * A cached discovery document and when it stops being served.
 */
type DiscoveryEntry = {
  /**
   * Time at which the entry expires and stops being served, in epoch milliseconds.
   */
  readonly expiresAtMs: number;

  /**
   * Validated authorization server metadata.
   */
  readonly metadata: oauth.AuthorizationServer;
};

/**
 * A remembered discovery failure.
 */
type FailureEntry = {
  /**
   * Time after which the failure is forgotten, in epoch milliseconds.
   */
  readonly expiresAtMs: number;
};

/**
 * OpenID Connect discovery for the configured identity providers.
 *
 * Resolved metadata is cached for an hour in a bounded cache owned by the layer, keyed by the
 * configured issuer. Only resolved metadata is cached and no pending request is ever shared, so a
 * failure of one request cannot fail another (`Cache` would share in-flight lookups and keep failed
 * ones, which this contract forbids). With `rememberFailure`, a failure is also remembered for ten
 * seconds and repeated calls fail without a request, so endpoints reachable by unauthenticated
 * callers do not fetch per request during an outage.
 *
 * Discovery goes through `IssuerHttp`: HTTPS, configured issuer hosts only, no redirects. The
 * reported issuer must equal the configured issuer exactly.
 */
export class OidcDiscovery extends Context.Service<
  OidcDiscovery,
  {
    /**
     * Returns the validated authorization server metadata of a provider.
     */
    readonly discover: (
      config: OidcProviderConfig,
      options?: { rememberFailure?: boolean },
    ) => Effect.Effect<oauth.AuthorizationServer, LoginError>;

    /**
     * Returns cached Google OIDC authorization server metadata, remembering recent failures so
     * unauthenticated login-start requests cannot trigger per-request discovery fetches during an
     * outage.
     */
    readonly discoverGoogle: Effect.Effect<oauth.AuthorizationServer, LoginError>;
  }
>()('@tarlane/web/OidcDiscovery') {
  /**
   * Live layer with empty caches.
   */
  static readonly layer: Layer.Layer<OidcDiscovery, never, IssuerHttp> = Layer.effect(
    OidcDiscovery,
    Effect.gen(function* () {
      const http = yield* IssuerHttp;
      const resolved = yield* Ref.make<ReadonlyMap<string, DiscoveryEntry>>(new Map());
      const failures = yield* Ref.make<ReadonlyMap<string, FailureEntry>>(new Map());
      const discoverCached = makeCachedDiscover(resolved, failures);
      return OidcDiscovery.of({
        discover: Effect.fn('OidcDiscovery.discover')(function* (config, options = {}) {
          return yield* discoverCached({
            key: config.issuer,
            provider: config.id,
            rememberFailure: options.rememberFailure === true,
            fetchMetadata: loadProviderDiscovery(http, config),
          });
        }),
        discoverGoogle: discoverCached({
          key: GOOGLE_ISSUER_URL,
          provider: 'google',
          rememberFailure: true,
          fetchMetadata: loadGoogleDiscovery,
        }).pipe(Effect.withSpan('OidcDiscovery.discoverGoogle')),
      });
    }),
  );
}

/**
 * Fetches and validates discovery metadata for one configured OIDC issuer through `IssuerHttp`.
 */
const loadProviderDiscovery = Effect.fnUntraced(function* (
  http: IssuerHttp['Service'],
  config: OidcProviderConfig,
) {
  const fetch = yield* http.oauthFetch;
  return yield* Effect.tryPromise({
    try: async () => {
      const issuerUrl = new URL(config.issuer);
      const response = await oauth.discoveryRequest(issuerUrl, {
        algorithm: 'oidc',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        [oauth.customFetch]: fetch,
      });
      const metadata = await oauth.processDiscoveryResponse(issuerUrl, response);
      return validateDiscoveryMetadata(config, issuerUrl, metadata);
    },
    catch: (error) =>
      new LoginError({
        provider: config.id,
        code: `${config.id}_callback_failed`,
        cause: sanitizeErrorCause(error),
      }),
  });
});

/**
 * Fetches and validates Google OIDC discovery metadata. Google is a fixed host, so `oauth4webapi`
 * uses its default fetch with an explicit timeout.
 */
const loadGoogleDiscovery = Effect.tryPromise({
  try: async () => {
    const issuerUrl = new URL(GOOGLE_ISSUER_URL);
    const response = await oauth.discoveryRequest(issuerUrl, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return oauth.processDiscoveryResponse(issuerUrl, response);
  },
  catch: (error) =>
    new LoginError({
      provider: 'google',
      code: 'google_callback_failed',
      cause: sanitizeErrorCause(error),
    }),
});

/**
 * Builds the cached discovery lookup backed by bounded TTL and failure-backoff refs.
 */
function makeCachedDiscover(
  resolved: Ref.Ref<ReadonlyMap<string, DiscoveryEntry>>,
  failures: Ref.Ref<ReadonlyMap<string, FailureEntry>>,
) {
  return Effect.fnUntraced(function* (params: {
    readonly key: string;
    readonly provider: string;
    readonly rememberFailure: boolean;
    readonly fetchMetadata: Effect.Effect<oauth.AuthorizationServer, LoginError>;
  }) {
    const { key, provider, rememberFailure, fetchMetadata } = params;
    const cached = (yield* Ref.get(resolved)).get(key);
    if (cached !== undefined && cached.expiresAtMs > (yield* Clock.currentTimeMillis)) {
      return cached.metadata;
    }

    // Endpoints reachable by unauthenticated callers use this to avoid an outbound fetch per
    // request during an outage.
    if (rememberFailure) {
      const failure = (yield* Ref.get(failures)).get(key);
      if (failure !== undefined && failure.expiresAtMs > (yield* Clock.currentTimeMillis)) {
        return yield* new LoginError({
          provider,
          code: `${provider}_callback_failed`,
          cause: {
            name: 'DiscoveryRecentlyFailed',
            code: null,
            message: 'discovery failed recently',
          },
        });
      }
    }

    const metadata = yield* fetchMetadata.pipe(
      Effect.tapError(() =>
        rememberFailure
          ? Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              yield* Ref.update(failures, (map) =>
                withBoundedEntry(map, key, { expiresAtMs: now + DISCOVERY_FAILURE_TTL_MS }, now),
              );
            })
          : Effect.void,
      ),
    );
    const now = yield* Clock.currentTimeMillis;
    yield* Ref.update(failures, (map) => {
      const next = new Map(map);
      next.delete(key);
      return next;
    });
    yield* Ref.update(resolved, (map) =>
      withBoundedEntry(map, key, { expiresAtMs: now + DISCOVERY_TTL_MS, metadata }, now),
    );

    return metadata;
  });
}

/**
 * Validates that discovered OIDC endpoints stay on the configured issuer host and support required
 * PKCE and token authentication methods.
 */
function validateDiscoveryMetadata(
  config: OidcProviderConfig,
  issuerUrl: URL,
  metadata: oauth.AuthorizationServer,
): oauth.AuthorizationServer {
  for (const endpoint of [
    metadata.authorization_endpoint,
    metadata.jwks_uri,
    metadata.token_endpoint,
    metadata.userinfo_endpoint,
    metadata.end_session_endpoint,
  ]) {
    if (endpoint !== undefined && !isTrustedIssuerUrl(new URL(endpoint), issuerUrl.host)) {
      throw new Error('issuer_endpoint_invalid');
    }
  }

  // The library compares normalized URLs; the ID token `iss` check needs the exact string.
  if (metadata.issuer !== config.issuer) {
    throw new Error('issuer_mismatch');
  }

  if (
    metadata.code_challenge_methods_supported !== undefined &&
    !metadata.code_challenge_methods_supported.includes('S256')
  ) {
    throw new Error('pkce_s256_unsupported');
  }

  if (
    metadata.token_endpoint_auth_methods_supported !== undefined &&
    !metadata.token_endpoint_auth_methods_supported.includes(config.tokenAuthMethod)
  ) {
    throw new Error(`token_auth_method_unsupported: ${config.tokenAuthMethod}`);
  }

  return metadata;
}

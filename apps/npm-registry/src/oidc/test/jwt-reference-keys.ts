import type { WorkloadProviderAdapter } from '@tarlane/trusted-publishing';

import { Cause, Context, Duration, Effect, Layer, Ref, Schema } from 'effect';

import type { JsonRecord } from '../../runtime/json.ts';

import { isJsonRecord } from '../../runtime/json.ts';
import { nowMillis } from '../../runtime/time.ts';
import { UpstreamHttp } from '../../upstreams/http.ts';

/**
 * Timeout for provider discovery and JWKS fetches.
 */
const OIDC_FETCH_TIMEOUT_MS = 2000;

/**
 * TTL for provider discovery and imported signing keys.
 */
const OIDC_CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * Most entries kept in each discovery, JWKS, and key cache.
 */
const MAX_CACHE_ENTRIES = 64;

/**
 * Reason reported for any token that is not a well-formed, verifiable JWT.
 */
export const MALFORMED_TOKEN_REASON = 'malformed token';

/**
 * Raised when an OIDC JWT fails verification.
 */
export class OidcJwtError extends Schema.TaggedError<OidcJwtError>()('OidcJwtError', {
  /**
   * Short verification failure reason, such as `expired token`.
   */
  reason: Schema.String,
}) {}

/**
 * Internal transport or decode error while loading a reference OIDC document.
 */
class ReferenceFetchError extends Schema.TaggedError<ReferenceFetchError>()('ReferenceFetchError', {
  /**
   * Underlying transport, timeout, URL, or JSON decode failure.
   */
  cause: Schema.Defect(),
}) {}

/**
 * Parses JSON text into a typed JSON value.
 */
export const decodeJsonText = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));

/**
 * What {@link OidcKeys.keyFor} needs to find the key that signed a token.
 */
export type SigningKeyRequest = {
  /**
   * Provider adapter of the token's issuer, which decides where keys may come from.
   */
  provider: Pick<WorkloadProviderAdapter, 'discoveryUrl' | 'allowsJwksUri' | 'pinnedJwksUri'>;

  /**
   * Issuer claim of the token.
   */
  issuer: string;

  /**
   * Key id from the token header.
   */
  kid: string;

  /**
   * Signature algorithm from the token header (`ES256` or `RS256`).
   */
  alg: string;

  /**
   * Fetch implementation that stands in for the network; specs inject it.
   */
  fetchJwks: typeof fetch | undefined;

  /**
   * Cache partition.
   */
  cacheKey: string | undefined;
};

/**
 * One cached provider discovery result.
 */
type DiscoveryEntry = {
  /**
   * JWKS URI the provider's discovery document named.
   */
  jwksUri: string;

  /**
   * When the entry stops being served, in epoch milliseconds.
   */
  expiresAtMs: number;
};

/**
 * One cached JWKS document.
 */
type JwksEntry = {
  /**
   * The document's `keys` array.
   */
  keys: ReadonlyArray<Schema.Json>;

  /**
   * When the entry stops being served, in epoch milliseconds.
   */
  expiresAtMs: number;
};

/**
 * One cached imported verification key.
 */
type KeyEntry = {
  /**
   * Key ready for `crypto.subtle.verify`.
   */
  key: CryptoKey;

  /**
   * When the entry stops being served, in epoch milliseconds.
   */
  expiresAtMs: number;
};

/**
 * Shared caches and document fetcher owned by one reference {@link OidcKeys} instance.
 */
type ReferenceKeyResolverDeps = {
  /**
   * Cached discovery lookups.
   */
  readonly discoveryCache: Ref.Ref<ReadonlyMap<string, DiscoveryEntry>>;

  /**
   * Cached JWKS key arrays.
   */
  readonly jwksCache: Ref.Ref<ReadonlyMap<string, JwksEntry>>;

  /**
   * Cached imported `CryptoKey`s.
   */
  readonly keyCache: Ref.Ref<ReadonlyMap<string, KeyEntry>>;

  /**
   * Fetches a discovery or JWKS JSON document.
   */
  readonly fetchDocument: (
    request: SigningKeyRequest,
    url: string,
  ) => Effect.Effect<Schema.Json | null>;

  /**
   * Resolves the cache partition key for a request.
   */
  readonly partitionOf: (request: SigningKeyRequest) => string;
};

/**
 * Resolves and caches the keys OIDC providers sign tokens with (pre-`effect/jose` reference
 * oracle).
 */
export class OidcKeys extends Context.Service<
  OidcKeys,
  {
    /**
     * Returns the key that verifies a token's signature, fetching discovery and JWKS documents as
     * needed.
     */
    readonly keyFor: (request: SigningKeyRequest) => Effect.Effect<CryptoKey | null, OidcJwtError>;
  }
>()('@tarlane/npm-registry/OidcKeysReference') {
  /**
   * Live layer. Needs `UpstreamHttp`, through which provider documents are fetched unless a request
   * injects its own fetch implementation.
   */
  static readonly layer: Layer.Layer<OidcKeys, never, UpstreamHttp> = Layer.effect(
    OidcKeys,
    Effect.gen(function* () {
      const http = yield* UpstreamHttp;
      const discoveryCache = yield* Ref.make<ReadonlyMap<string, DiscoveryEntry>>(new Map());
      const jwksCache = yield* Ref.make<ReadonlyMap<string, JwksEntry>>(new Map());
      const keyCache = yield* Ref.make<ReadonlyMap<string, KeyEntry>>(new Map());
      const deps: ReferenceKeyResolverDeps = {
        discoveryCache,
        jwksCache,
        keyCache,
        partitionOf: makePartitionResolver(),
        fetchDocument: (request, url) =>
          fetchJson(request.fetchJwks, url).pipe(Effect.provideService(UpstreamHttp, http)),
      };
      const keyFor = Effect.fn('OidcKeys.keyFor')(function* (request: SigningKeyRequest) {
        return yield* resolveReferenceSigningKey(deps, request);
      });
      return OidcKeys.of({ keyFor });
    }),
  );
}

/**
 * Builds a stateful partition key resolver for one reference {@link OidcKeys} instance.
 */
function makePartitionResolver(): (request: SigningKeyRequest) => string {
  const fetcherIds = new WeakMap<typeof fetch, string>();
  let nextFetcherId = 0;

  return ({ fetchJwks, cacheKey }: SigningKeyRequest): string => {
    if (cacheKey !== undefined) {
      return cacheKey;
    }

    if (fetchJwks === undefined) {
      return 'default';
    }

    let id = fetcherIds.get(fetchJwks);
    if (id === undefined) {
      nextFetcherId += 1;
      id = `fetch:${nextFetcherId}`;
      fetcherIds.set(fetchJwks, id);
    }

    return id;
  };
}

/**
 * Resolves and caches the `CryptoKey` for one reference OIDC token request.
 */
const resolveReferenceSigningKey = Effect.fnUntraced(function* (
  deps: ReferenceKeyResolverDeps,
  request: SigningKeyRequest,
) {
  const { provider, issuer, kid, alg } = request;
  const partition = deps.partitionOf(request);
  const pinnedJwksUri = provider.pinnedJwksUri?.(issuer) ?? null;
  const cacheIssuer = pinnedJwksUri ?? issuer;
  const nowMs = yield* nowMillis;
  const jwksUri =
    pinnedJwksUri ?? (yield* resolveDiscoveredJwksUri(deps, request, partition, nowMs));
  if (jwksUri === null) {
    return null;
  }

  const keyCacheKey = `${partition}:${cacheIssuer}:${kid}:${alg}`;
  const cachedKey = (yield* Ref.get(deps.keyCache)).get(keyCacheKey);
  if (cachedKey !== undefined && cachedKey.expiresAtMs > nowMs) {
    return cachedKey.key;
  }

  const jwksKeys = yield* loadJwksKeys({
    deps,
    request,
    jwksCacheKey: `${partition}:${cacheIssuer}:${jwksUri}`,
    jwksUri,
    nowMs,
  });
  if (jwksKeys === null) {
    return null;
  }

  const jwk = jwksKeys.find((candidate) => isJsonRecord(candidate) && candidate.kid === kid);
  if (!isJsonRecord(jwk)) {
    return null;
  }

  if (typeof jwk.alg === 'string' && jwk.alg !== alg) {
    return null;
  }

  const webKey = toJsonWebKey(jwk);
  if (webKey === null) {
    return yield* new OidcJwtError({ reason: MALFORMED_TOKEN_REASON });
  }

  const key = yield* Effect.tryPromise({
    try: () => crypto.subtle.importKey('jwk', webKey, importAlgorithm(alg), false, ['verify']),
    catch: () => new OidcJwtError({ reason: MALFORMED_TOKEN_REASON }),
  });
  yield* Ref.update(deps.keyCache, (cache) =>
    withBoundedEntry(cache, keyCacheKey, { key, expiresAtMs: nowMs + OIDC_CACHE_TTL_MS }, nowMs),
  );
  return key;
});

/**
 * Resolves a provider's JWKS URI via cached or fresh OIDC discovery.
 */
const resolveDiscoveredJwksUri = Effect.fnUntraced(function* (
  deps: ReferenceKeyResolverDeps,
  request: SigningKeyRequest,
  partition: string,
  nowMs: number,
) {
  const { provider, issuer } = request;
  const discoveryUrl = provider.discoveryUrl(issuer);
  if (discoveryUrl === null) {
    return null;
  }

  const discoveryCacheKey = `${partition}:${issuer}`;
  const cachedDiscovery = (yield* Ref.get(deps.discoveryCache)).get(discoveryCacheKey);
  let jwksUri =
    cachedDiscovery !== undefined && cachedDiscovery.expiresAtMs > nowMs
      ? cachedDiscovery.jwksUri
      : null;
  if (jwksUri === null) {
    const configuration = yield* deps.fetchDocument(request, discoveryUrl);
    if (!isJsonRecord(configuration) || typeof configuration.jwks_uri !== 'string') {
      return null;
    }

    jwksUri = configuration.jwks_uri;
    if (!provider.allowsJwksUri(issuer, jwksUri)) {
      return null;
    }

    const discovered = { jwksUri, expiresAtMs: nowMs + OIDC_CACHE_TTL_MS };
    yield* Ref.update(deps.discoveryCache, (cache) =>
      withBoundedEntry(cache, discoveryCacheKey, discovered, nowMs),
    );
  }

  return provider.allowsJwksUri(issuer, jwksUri) ? jwksUri : null;
});

/**
 * Loads the `keys` array of a provider JWKS document from cache or network.
 */
const loadJwksKeys = Effect.fnUntraced(function* (params: {
  deps: ReferenceKeyResolverDeps;
  request: SigningKeyRequest;
  jwksCacheKey: string;
  jwksUri: string;
  nowMs: number;
}) {
  const { deps, request, jwksCacheKey, jwksUri, nowMs } = params;
  const cachedJwks = (yield* Ref.get(deps.jwksCache)).get(jwksCacheKey);
  if (cachedJwks !== undefined && cachedJwks.expiresAtMs > nowMs) {
    return cachedJwks.keys;
  }

  const jwks = yield* deps.fetchDocument(request, jwksUri);
  if (!isJsonRecord(jwks) || !Array.isArray(jwks.keys)) {
    return null;
  }

  const fetchedKeys: ReadonlyArray<Schema.Json> = jwks.keys;
  yield* Ref.update(deps.jwksCache, (cache) =>
    withBoundedEntry(
      cache,
      jwksCacheKey,
      { keys: fetchedKeys, expiresAtMs: nowMs + OIDC_CACHE_TTL_MS },
      nowMs,
    ),
  );
  return fetchedKeys;
});

/**
 * String fields forwarded from a parsed JSON record to Web Crypto's `importKey('jwk', ...)`.
 */
const JWK_STRING_FIELDS = [
  'kty',
  'crv',
  'x',
  'y',
  'n',
  'e',
  'd',
  'p',
  'q',
  'dp',
  'dq',
  'qi',
  'k',
  'alg',
  'use',
] as const;

/**
 * Builds a typed `JsonWebKey` from a parsed JSON object without unsafe type assertions. Returns
 * `null` if any standard JWK member has an invalid type (which Web Crypto would reject).
 */
function toJsonWebKey(jwk: JsonRecord): JsonWebKey | null {
  if (typeof jwk.kty !== 'string') {
    return null;
  }

  const webKey: JsonWebKey = { kty: jwk.kty };
  for (const field of JWK_STRING_FIELDS) {
    const value = jwk[field];
    if (value !== undefined) {
      if (typeof value === 'string') {
        webKey[field] = value;
      } else if (field !== 'alg' && field !== 'use') {
        return null;
      }
    }
  }

  if (jwk.ext !== undefined) {
    webKey.ext = Boolean(jwk.ext);
  }

  if (jwk.key_ops !== undefined) {
    if (!Array.isArray(jwk.key_ops) || !jwk.key_ops.every((entry) => typeof entry === 'string')) {
      return null;
    }

    webKey.key_ops = [...jwk.key_ops];
  }

  return webKey;
}

/**
 * Returns a copy of a cache with the entry stored, first dropping expired entries and then the
 * oldest ones so the cache never holds more than {@link MAX_CACHE_ENTRIES} entries.
 */
function withBoundedEntry<T extends { expiresAtMs: number }>(
  cache: ReadonlyMap<string, T>,
  key: string,
  value: T,
  nowMs: number,
): ReadonlyMap<string, T> {
  const next = new Map(cache);
  next.delete(key);
  if (next.size >= MAX_CACHE_ENTRIES) {
    for (const [existingKey, entry] of next) {
      if (entry.expiresAtMs <= nowMs) {
        next.delete(existingKey);
      }
    }
  }

  for (const existingKey of next.keys()) {
    if (next.size < MAX_CACHE_ENTRIES) {
      break;
    }

    next.delete(existingKey);
  }

  next.set(key, value);
  return next;
}

/**
 * Fetches a provider JSON document, or null when it cannot be had.
 */
const fetchJson = Effect.fnUntraced(function* (fetchJwks: typeof fetch | undefined, url: string) {
  const document: Effect.Effect<Schema.Json | null, ReferenceFetchError, UpstreamHttp> =
    fetchJwks === undefined ? fetchGuardedJson(url) : fetchInjectedJson(fetchJwks, url);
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
    catch: (cause) => new ReferenceFetchError({ cause }),
  });
  const { text } = yield* http
    .fetchText(parsed, { headers: { Accept: 'application/json' } }, OIDC_FETCH_TIMEOUT_MS)
    .pipe(Effect.mapError((cause) => new ReferenceFetchError({ cause })));
  return text === null
    ? null
    : yield* decodeJsonText(text).pipe(
        Effect.mapError((cause) => new ReferenceFetchError({ cause })),
      );
});

/**
 * Fetches and parses a JSON document with an injected fetch implementation; non-2xx answers are
 * null.
 */
function fetchInjectedJson(
  fetchJwks: typeof fetch,
  url: string,
): Effect.Effect<Schema.Json | null, ReferenceFetchError> {
  return Effect.tryPromise({
    try: async (signal) => {
      const response = await fetchJwks(url, { signal });
      return response.ok ? response.text() : null;
    },
    catch: (cause) => new ReferenceFetchError({ cause }),
  }).pipe(
    Effect.timeout(Duration.millis(OIDC_FETCH_TIMEOUT_MS)),
    Effect.flatMap((text) => (text === null ? Effect.succeed(null) : decodeJsonText(text))),
    Effect.mapError((cause) => new ReferenceFetchError({ cause })),
  );
}

/**
 * Provides Web Crypto `importKey` algorithm parameters for `ES256` and `RS256`.
 */
function importAlgorithm(alg: string): Parameters<typeof crypto.subtle.importKey>[2] {
  if (alg === 'ES256') {
    return { name: 'ECDSA', namedCurve: 'P-256' };
  }

  return { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
}

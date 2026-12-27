import type { WorkloadProviderAdapter } from '@tarlane/trusted-publishing';
import type { JoseError } from 'effect/jose';

import { Context, Effect, Layer, Ref, Schema } from 'effect';
import { SecureRandom, Signature } from 'effect/crypto';
import { Jwk, Jws } from 'effect/jose';

import type { JsonRecord } from '../runtime/json.ts';
import type { JwksFetch } from './key-fetch.ts';

import { isJsonRecord } from '../runtime/json.ts';
import { nowMillis } from '../runtime/time.ts';
import { UpstreamHttp } from '../upstreams/http.ts';
import { fetchOidcJson } from './key-fetch.ts';
import { isTrustedIssuerUrl, trustedIssuerHost, TrustedIssuerHttp } from './trusted-issuer.ts';

export { decodeJsonText } from './key-fetch.ts';
export type { JwksFetch } from './key-fetch.ts';
export { TRUSTED_ISSUER_HOSTS, trustedIssuerHost } from './trusted-issuer.ts';

/**
 * Signature algorithms a trusted publisher token may use. Nothing else is accepted, whatever the
 * key set offers.
 */
export const SUPPORTED_ALGORITHMS = ['ES256', 'RS256'] as const;

/**
 * One of {@link SUPPORTED_ALGORITHMS}.
 */
export type SupportedAlgorithm = (typeof SUPPORTED_ALGORITHMS)[number];

/**
 * Reason reported for any token that is not a well-formed, verifiable JWT.
 */
export const MALFORMED_TOKEN_REASON = 'malformed token';

/**
 * TTL for provider discovery and imported signing keys.
 */
const OIDC_CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * Most entries kept in each discovery, JWKS, and key cache. Cache keys come from
 * attacker-influenced token fields (issuer, key id), so every cache is bounded; the oldest entry is
 * dropped first.
 */
const MAX_CACHE_ENTRIES = 64;

/**
 * Discovery endpoint fields that must not escape a trusted issuer host.
 */
const DISCOVERY_ENDPOINT_FIELDS = [
  'jwks_uri',
  'token_endpoint',
  'userinfo_endpoint',
  'end_session_endpoint',
] as const;

/**
 * Raised when an OIDC JWT fails verification.
 *
 * The reason is a short diagnostic used for audit categorization; clients only ever see the generic
 * npm unauthorized message.
 */
export class OidcJwtError extends Schema.TaggedError<OidcJwtError>()('OidcJwtError', {
  /**
   * Short verification failure reason, such as `expired token`.
   */
  reason: Schema.String,
}) {}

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
  alg: SupportedAlgorithm;

  /**
   * Fetch implementation that stands in for the network; specs inject it. Without it, fixed issuer
   * hosts use the trusted issuer client; other hosts use guarded `UpstreamHttp`.
   */
  fetchJwks: JwksFetch | undefined;

  /**
   * Cache partition. Defaults to one partition per injected fetch implementation, or a shared one
   * for the network fetch.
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
 * One cached JWKS document and the verified public keys imported from it.
 *
 * Keeping imported keys inside their owning JWKS entry guarantees they are discarded atomically
 * whenever the JWKS entry expires or discovery rotates `jwks_uri`.
 */
type JwksEntry = {
  /**
   * The document's `keys` array.
   */
  keys: ReadonlyArray<Schema.Json>;

  /**
   * Verified imported keys keyed by `${kid}:${alg}`. Populated only after a signature check passes.
   */
  importedKeys: Map<string, Jwk.PublicKey>;

  /**
   * When the entry stops being served, in epoch milliseconds.
   */
  expiresAtMs: number;
};

/**
 * Shared caches and document fetcher owned by one {@link OidcKeys} instance.
 */
type OidcKeyResolverDeps = {
  /**
   * Cached discovery lookups keyed by partition and issuer.
   */
  readonly discoveryCache: Ref.Ref<ReadonlyMap<string, DiscoveryEntry>>;

  /**
   * Cached JWKS key arrays and derived imported keys, keyed by partition, issuer, and JWKS URI.
   */
  readonly jwksCache: Ref.Ref<ReadonlyMap<string, JwksEntry>>;

  /**
   * Fetches a discovery or JWKS JSON document for the current request.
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
 * Decodes an untrusted JWK object into an `effect/jose` public JWK.
 */
const decodePublicJwk = Schema.decodeUnknownEffect(Jwk.PublicJwk);

/**
 * `Signature` over `crypto.subtle`, which verifying an ES256 or RS256 token needs.
 */
const signatureLayer = Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

/**
 * Resolves and caches the keys OIDC providers sign tokens with.
 *
 * Discovery documents and JWKS documents (with their verified imported keys) are cached for up to
 * ten minutes in two bounded caches owned by the layer. Cache keys come from attacker-influenced
 * token fields (issuer, key id), so each cache holds at most {@link MAX_CACHE_ENTRIES} entries and
 * drops expired and then oldest entries first. Only successful lookups are cached, and imported
 * keys are stored inside their owning JWKS entry only after signature verification succeeds.
 */
export class OidcKeys extends Context.Service<
  OidcKeys,
  {
    /**
     * Returns the key that verifies a token's signature, fetching discovery and JWKS documents as
     * needed. Resolves to null when the issuer has no usable key for the token; fails with a
     * malformed-token error when the matching JWK cannot be imported.
     */
    readonly keyFor: (
      request: SigningKeyRequest,
    ) => Effect.Effect<Jwk.PublicKey | null, OidcJwtError>;

    /**
     * Verifies a compact JWS signature against an imported public key.
     */
    readonly verifySignature: (
      token: string,
      key: Jwk.PublicKey,
    ) => Effect.Effect<void, JoseError.JoseError>;

    /**
     * Resolves the signing key for `request`, verifies `token`'s compact JWS signature, and caches
     * the imported key inside its owning JWKS entry only after verification succeeds.
     */
    readonly verifyToken: (
      request: SigningKeyRequest,
      token: string,
    ) => Effect.Effect<void, OidcJwtError>;
  }
>()('@tarlane/npm-registry/OidcKeys') {
  /**
   * Layer without its transports. Fixed provider hosts use `TrustedIssuerHttp` with host checks;
   * other issuer hosts need guarded `UpstreamHttp`. Specs provide a `TrustedIssuerHttp.layerTest`
   * fake; requests may inject a fetch.
   */
  static readonly layerNoDeps: Layer.Layer<OidcKeys, never, UpstreamHttp | TrustedIssuerHttp> =
    Layer.effect(
      OidcKeys,
      Effect.gen(function* () {
        const http = yield* UpstreamHttp;
        const trustedClient = yield* TrustedIssuerHttp;
        const signature = yield* Signature.Signature;
        const deps: OidcKeyResolverDeps = {
          discoveryCache: yield* Ref.make<ReadonlyMap<string, DiscoveryEntry>>(new Map()),
          jwksCache: yield* Ref.make<ReadonlyMap<string, JwksEntry>>(new Map()),
          partitionOf: makePartitionResolver(),
          fetchDocument: (request, url) =>
            fetchOidcJson(request.fetchJwks, url, request.issuer, trustedClient).pipe(
              Effect.provideService(UpstreamHttp, http),
            ),
        };
        const keyFor = Effect.fn('OidcKeys.keyFor')(function* (request: SigningKeyRequest) {
          return yield* resolveSigningKey(deps, request);
        });
        /**
         * Verifies a compact JWS signature using the captured Web Crypto signature service.
         */
        const verifySignature = (token: string, key: Jwk.PublicKey) =>
          Jws.verify(token, key).pipe(
            Effect.asVoid,
            Effect.provideService(Signature.Signature, signature),
          );
        const verifyToken = Effect.fn('OidcKeys.verifyToken')(function* (
          request: SigningKeyRequest,
          token: string,
        ) {
          const entry = yield* resolveJwksEntry(deps, request);
          if (entry === null) {
            return yield* new OidcJwtError({ reason: 'signing key unavailable' });
          }

          const keySlot = `${request.kid}:${request.alg}`;
          const cachedKey = entry.importedKeys.get(keySlot);
          const key =
            cachedKey ?? (yield* selectAndImportKey(entry.keys, request.kid, request.alg));
          if (key === null) {
            return yield* new OidcJwtError({ reason: 'signing key unavailable' });
          }

          yield* verifySignature(token, key).pipe(
            Effect.mapError(
              (error) =>
                new OidcJwtError({
                  reason:
                    error.reason._tag === 'SignatureVerificationFailed'
                      ? 'invalid signature'
                      : MALFORMED_TOKEN_REASON,
                }),
            ),
          );
          if (cachedKey === undefined) {
            rememberImportedKey(entry.importedKeys, keySlot, key);
          }

          return undefined;
        });
        return OidcKeys.of({ keyFor, verifySignature, verifyToken });
      }),
    ).pipe(Layer.provide(signatureLayer));

  /**
   * Live layer: {@link OidcKeys.layerNoDeps} over the platform fetch for fixed provider hosts. Other
   * issuer hosts still need guarded `UpstreamHttp`.
   */
  static readonly layer: Layer.Layer<OidcKeys, never, UpstreamHttp> = OidcKeys.layerNoDeps.pipe(
    Layer.provide(TrustedIssuerHttp.layer),
  );
}

/**
 * Builds a stateful partition key resolver for one {@link OidcKeys} instance.
 */
function makePartitionResolver(): (request: SigningKeyRequest) => string {
  const fetcherIds = new WeakMap<JwksFetch, string>();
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
 * Resolves the active {@link JwksEntry} for one OIDC token request, capping its lifetime to its
 * source discovery entry when discovery was used.
 */
const resolveJwksEntry = Effect.fnUntraced(function* (
  deps: OidcKeyResolverDeps,
  request: SigningKeyRequest,
) {
  const { provider, issuer } = request;
  const partition = deps.partitionOf(request);
  // Providers with pinned keys skip discovery, and their caches ignore the
  // issuer string, so unauthenticated tokens cannot create per-issuer entries.
  const pinnedJwksUri = provider.pinnedJwksUri?.(issuer) ?? null;
  const cacheIssuer = pinnedJwksUri ?? issuer;
  const nowMs = yield* nowMillis;
  const discovery =
    pinnedJwksUri === null
      ? yield* resolveDiscoveredJwksUri(deps, request, partition, nowMs)
      : { jwksUri: pinnedJwksUri, expiresAtMs: nowMs + OIDC_CACHE_TTL_MS };
  if (discovery === null) {
    return null;
  }

  return yield* loadJwksEntry({
    deps,
    request,
    jwksCacheKey: `${partition}:${cacheIssuer}:${discovery.jwksUri}`,
    jwksUri: discovery.jwksUri,
    maxExpiresAtMs: discovery.expiresAtMs,
    nowMs,
  });
});

/**
 * Resolves the public signing key for one OIDC token request.
 */
const resolveSigningKey = Effect.fnUntraced(function* (
  deps: OidcKeyResolverDeps,
  request: SigningKeyRequest,
) {
  const entry = yield* resolveJwksEntry(deps, request);
  if (entry === null) {
    return null;
  }

  const keySlot = `${request.kid}:${request.alg}`;
  const cachedKey = entry.importedKeys.get(keySlot);
  if (cachedKey !== undefined) {
    return cachedKey;
  }

  return yield* selectAndImportKey(entry.keys, request.kid, request.alg);
});

/**
 * Resolves a provider's JWKS URI and expiry via cached or fresh OIDC discovery.
 */
const resolveDiscoveredJwksUri = Effect.fnUntraced(function* (
  deps: OidcKeyResolverDeps,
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
  let entry =
    cachedDiscovery !== undefined && cachedDiscovery.expiresAtMs > nowMs ? cachedDiscovery : null;
  if (entry === null) {
    const configuration = yield* deps.fetchDocument(request, discoveryUrl);
    if (
      !isJsonRecord(configuration) ||
      typeof configuration.jwks_uri !== 'string' ||
      !discoveryEndpointsAllowed(issuer, configuration)
    ) {
      return null;
    }

    const discoveredUri = configuration.jwks_uri;
    if (!provider.allowsJwksUri(issuer, discoveredUri)) {
      return null;
    }

    const discoveredEntry: DiscoveryEntry = {
      jwksUri: discoveredUri,
      expiresAtMs: nowMs + OIDC_CACHE_TTL_MS,
    };
    entry = discoveredEntry;
    yield* Ref.update(deps.discoveryCache, (cache) =>
      withBoundedEntry(cache, discoveryCacheKey, discoveredEntry, nowMs),
    );
  }

  return provider.allowsJwksUri(issuer, entry.jwksUri) ? entry : null;
});

/**
 * Loads the {@link JwksEntry} of a provider JWKS document from cache or network, capping its expiry
 * at `maxExpiresAtMs` so derived caches never outlive their discovery entry.
 */
const loadJwksEntry = Effect.fnUntraced(function* (params: {
  deps: OidcKeyResolverDeps;
  request: SigningKeyRequest;
  jwksCacheKey: string;
  jwksUri: string;
  maxExpiresAtMs: number;
  nowMs: number;
}) {
  const { deps, request, jwksCacheKey, jwksUri, maxExpiresAtMs, nowMs } = params;
  const cachedJwks = (yield* Ref.get(deps.jwksCache)).get(jwksCacheKey);
  if (cachedJwks !== undefined && cachedJwks.expiresAtMs > nowMs) {
    return cachedJwks;
  }

  const jwks = yield* deps.fetchDocument(request, jwksUri);
  if (!isJsonRecord(jwks) || !Array.isArray(jwks.keys)) {
    return null;
  }

  const entry: JwksEntry = {
    keys: jwks.keys,
    importedKeys: new Map(),
    expiresAtMs: Math.min(nowMs + OIDC_CACHE_TTL_MS, maxExpiresAtMs),
  };
  yield* Ref.update(deps.jwksCache, (cache) => withBoundedEntry(cache, jwksCacheKey, entry, nowMs));
  return entry;
});

/**
 * Stores one verified imported key inside its owning JWKS entry, bounding the entry's map size.
 */
function rememberImportedKey(
  importedKeys: Map<string, Jwk.PublicKey>,
  keySlot: string,
  key: Jwk.PublicKey,
): void {
  importedKeys.delete(keySlot);
  if (importedKeys.size >= MAX_CACHE_ENTRIES) {
    const oldest = importedKeys.keys().next().value;
    if (oldest !== undefined) {
      importedKeys.delete(oldest);
    }
  }

  importedKeys.set(keySlot, key);
}

/**
 * Selects the matching JWK by `kid`, validates its algorithm and `key_ops`, and imports it.
 */
const selectAndImportKey = Effect.fnUntraced(function* (
  jwksKeys: ReadonlyArray<Schema.Json>,
  kid: string,
  alg: SupportedAlgorithm,
) {
  const jwk = jwksKeys.find((candidate) => isJsonRecord(candidate) && candidate.kid === kid);
  if (!isJsonRecord(jwk)) {
    return null;
  }

  if (typeof jwk.alg === 'string' && jwk.alg !== alg) {
    return null;
  }

  // A JWK that is not a usable public key for the algorithm (wrong type or curve, private
  // members, another use, too small) is a malformed key, not a missing one. Web Crypto also
  // refused a `key_ops` list that repeats an entry, which `effect/jose` does not look at.
  if (Array.isArray(jwk.key_ops) && new Set(jwk.key_ops).size !== jwk.key_ops.length) {
    return yield* new OidcJwtError({ reason: MALFORMED_TOKEN_REASON });
  }

  const publicJwk = yield* decodePublicJwk(jwk).pipe(
    Effect.mapError(() => new OidcJwtError({ reason: MALFORMED_TOKEN_REASON })),
  );
  return yield* Jwk.importPublic(publicJwk, alg).pipe(
    Effect.mapError(() => new OidcJwtError({ reason: MALFORMED_TOKEN_REASON })),
  );
});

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
 * Rejects off-host endpoints before a discovery document can enter the cache.
 */
function discoveryEndpointsAllowed(issuer: string, configuration: JsonRecord): boolean {
  const host = trustedIssuerHost(issuer);
  if (host === null) {
    return true;
  }

  return DISCOVERY_ENDPOINT_FIELDS.every((field) => {
    const value = configuration[field];
    return value === undefined || (typeof value === 'string' && isTrustedIssuerUrl(host, value));
  });
}

import { Clock, Context, Effect, Layer, Ref, Schema } from 'effect';
import { JoseError, Jwks as JoseJwks, Jwk } from 'effect/jose';

import { withBoundedEntry } from './bounded-cache.server.ts';
import { sanitizeErrorCause } from './error-cause.server.ts';
import { IssuerHttp } from './issuer-http.server.ts';
import { SanitizedErrorCauseSchema } from './login-error.server.ts';

/**
 * Upper bound for fetching a JWKS document.
 */
const JWKS_TIMEOUT_MS = 10_000;

/**
 * How long a fetched JWKS is reused within one isolate.
 */
const JWKS_TTL_MS = 10 * 60 * 1000;

/**
 * Minimum time between two fetches of the same JWKS URI when a token names an unknown key id, so
 * unknown key ids cannot force a fetch per request.
 */
const JWKS_REFETCH_INTERVAL_MS = 30_000;

/**
 * Largest JWKS document accepted, in bytes. Enforced while the body streams, so a larger document
 * is cancelled instead of buffered.
 */
const MAX_JWKS_BYTES = 256 * 1024;

/**
 * The signing keys of an issuer cannot be loaded. It is not a token problem, so callers answer with
 * a server error that the sender may retry.
 */
export class JwksUnavailableError extends Schema.TaggedError<JwksUnavailableError>()(
  'JwksUnavailableError',
  {
    /**
     * Sanitized description of the underlying failure, when any.
     */
    detail: Schema.NullOr(SanitizedErrorCauseSchema),
  },
) {
  /**
   * Fixed text: the message is always `jwks_unavailable`.
   */
  override get message(): string {
    return 'jwks_unavailable';
  }
}

/**
 * Resolves the signing key for a token: the `effect/jose` key-set service.
 */
export type KeyResolver = JoseJwks.Jwks['Service'];

/**
 * Unvalidated JSON Web Key object as parsed from a remote JWKS document or provided by a test.
 */
export type RawJwk = {
  /**
   * JWK key type parameter (`RSA`, `EC`, `OKP`, etc.).
   */
  readonly kty?: unknown;

  /**
   * JWK curve parameter (`P-256`, `P-384`, `P-521`, `Ed25519`, etc.).
   */
  readonly crv?: unknown;

  /**
   * JWK key identifier parameter.
   */
  readonly kid?: unknown;

  /**
   * JWK algorithm parameter.
   */
  readonly alg?: unknown;

  /**
   * JWK public key use parameter.
   */
  readonly use?: unknown;

  /**
   * Web Crypto extractable parameter.
   */
  readonly ext?: unknown;

  /**
   * JWK key operations parameter.
   */
  readonly key_ops?: unknown;

  /**
   * Private member of AKP keys.
   */
  readonly priv?: unknown;

  /**
   * RSA modulus parameter.
   */
  readonly n?: unknown;

  /**
   * RSA public exponent parameter.
   */
  readonly e?: unknown;

  /**
   * EC or OKP x-coordinate parameter.
   */
  readonly x?: unknown;

  /**
   * EC y-coordinate parameter.
   */
  readonly y?: unknown;

  /**
   * Private key parameter.
   */
  readonly d?: unknown;

  /**
   * Symmetric key value parameter.
   */
  readonly k?: unknown;

  /**
   * Multi-prime RSA other primes info parameter.
   */
  readonly oth?: unknown;

  /**
   * X.509 certificate chain parameter.
   */
  readonly x5c?: unknown;

  /**
   * X.509 certificate SHA-1 thumbprint parameter.
   */
  readonly x5t?: unknown;

  /**
   * X.509 URL parameter.
   */
  readonly x5u?: unknown;
};

/**
 * What the key lookup of `effect/jose` is asked for.
 */
type KeySelection = Parameters<KeyResolver['resolve']>[0];

/**
 * Expected JWK key type and curve for an asymmetric signing algorithm.
 */
type ExpectedKeyType = {
  /**
   * Required `kty` member (`RSA`, `EC` or `OKP`).
   */
  readonly kty: string;

  /**
   * Required `crv` member for elliptic-curve and OKP keys.
   */
  readonly crv?: string;
};

/**
 * Whether a published key may verify a token. `effect/jose` already applies `kty`, `kid`, `alg`,
 * `use`, the presence of `verify` in `key_ops` and a 2048 bit minimum for RSA. It does not look at
 * three more members, so they are checked here and a key that carries them wrongly is not used:
 * `ext` has to be a boolean when present; `key_ops` has to be exactly `["verify"]` when present,
 * since it is handed to Web Crypto as the usages of a public key; and a truthy `priv` (the private
 * member of `AKP` keys) would make the key import as a private one, which Web Crypto refuses.
 */
const isVerificationKey = (key: RawJwk) =>
  (key.ext === undefined || typeof key.ext === 'boolean') &&
  (key.key_ops === undefined ||
    (Array.isArray(key.key_ops) && key.key_ops.length === 1 && key.key_ops[0] === 'verify')) &&
  !key.priv;

/**
 * Key type and curve a JWK must have to be offered for each asymmetric algorithm.
 */
const keyTypeByAlgorithm: Record<KeySelection['algorithm'], ExpectedKeyType> = {
  /**
   * ECDSA P-256.
   */
  ES256: { kty: 'EC', crv: 'P-256' },

  /**
   * ECDSA P-384.
   */
  ES384: { kty: 'EC', crv: 'P-384' },

  /**
   * ECDSA P-521.
   */
  ES512: { kty: 'EC', crv: 'P-521' },

  /**
   * Ed25519.
   */
  EdDSA: { kty: 'OKP', crv: 'Ed25519' },

  /**
   * RSASSA-PKCS1-v1_5 SHA-256.
   */
  RS256: { kty: 'RSA' },

  /**
   * RSASSA-PKCS1-v1_5 SHA-384.
   */
  RS384: { kty: 'RSA' },

  /**
   * RSASSA-PKCS1-v1_5 SHA-512.
   */
  RS512: { kty: 'RSA' },

  /**
   * RSASSA-PSS SHA-256.
   */
  PS256: { kty: 'RSA' },

  /**
   * RSASSA-PSS SHA-384.
   */
  PS384: { kty: 'RSA' },

  /**
   * RSASSA-PSS SHA-512.
   */
  PS512: { kty: 'RSA' },
};

/**
 * Whether a JWK `key_ops` member is absent or a deduplicated string array containing `"verify"`.
 */
const hasValidVerifyKeyOps = (keyOps: unknown): boolean =>
  keyOps === undefined ||
  (Array.isArray(keyOps) &&
    keyOps.every(
      (operation, index) => typeof operation === 'string' && keyOps.indexOf(operation) === index,
    ) &&
    keyOps.includes('verify'));

/**
 * Whether a published key counts as offered for a token. It checks only the members below and
 * counts every match, usable or not, so a second match makes the lookup ambiguous even when that
 * key could never be imported. `effect/jose` leaves malformed keys out before it matches, so
 * without this count a key set holding a valid key and a malformed one under the same `kid` (or a
 * token without a `kid`) would pick the valid key, where the token should be refused.
 */
const isOfferedByJose = (key: RawJwk, selection: KeySelection) => {
  const { kty, crv } = keyTypeByAlgorithm[selection.algorithm];
  return (
    (key.ext === undefined || typeof key.ext === 'boolean') &&
    hasValidVerifyKeyOps(key.key_ops) &&
    key.kty === kty &&
    (selection.kid === undefined || selection.kid === key.kid) &&
    (key.alg === undefined || key.alg === selection.algorithm) &&
    (key.use === undefined || key.use === 'sig') &&
    (crv === undefined || key.crv === crv)
  );
};

/**
 * The failure of a lookup whose only matching key cannot be used. Its fixed text names no key
 * member.
 */
const unusableKey = new JoseError.JoseError({
  reason: new JoseError.InvalidKey({ description: 'The matching key cannot verify the token' }),
});

/**
 * Type guard for public JWKs supported by `effect/jose`.
 */
const isPublicJwk = Schema.is(Jwk.PublicJwk);

/**
 * Builds the key resolver for the keys of a JWKS. Keys that are not public RSA, EC or OKP keys, or
 * whose members are malformed, are left out; the rest are picked by `kid`, `alg` and `use`. A
 * lookup that `jose` found ambiguous stays ambiguous, and one whose only match is unusable is a key
 * problem rather than an unknown key, so it does not trigger a refetch of the key set.
 */
export const makeKeyResolver = (keys: ReadonlyArray<RawJwk>): Effect.Effect<KeyResolver> =>
  Effect.map(
    JoseJwks.makeLocal({ keys: keys.filter(isVerificationKey).filter(isPublicJwk) }),
    (usable): KeyResolver => ({
      resolve: (selection) => {
        const offered = keys.filter((key) => isOfferedByJose(key, selection)).length;
        if (offered > 1) {
          return Effect.fail(new JoseError.JoseError({ reason: new JoseError.AmbiguousKey() }));
        }

        return usable.resolve(selection).pipe(
          Effect.catchIf(
            (error) => offered === 1 && error.reason._tag === 'KeyNotFound',
            () => Effect.fail(unusableKey),
          ),
          // Web Crypto refuses some malformed keys with an error `effect/crypto` does not classify
          // (workerd throws an `OperationError` for an RSA modulus or exponent it cannot use),
          // which arrives as a defect. The key is unusable, so the token is rejected rather than
          // answered with a 500.
          Effect.catchDefect(() => Effect.fail(unusableKey)),
        );
      },
    }),
  );

/**
 * A resolved key set and when it was fetched.
 */
type JwksEntry = {
  /**
   * Time at which the entry expires and stops being served, in epoch milliseconds.
   */
  readonly expiresAtMs: number;

  /**
   * Time the key set was fetched, in epoch milliseconds.
   */
  readonly fetchedAtMs: number;

  /**
   * Key resolver over the fetched set.
   */
  readonly keys: KeyResolver;
};

/**
 * The last attempt to fetch a key set, kept per URI by the layer.
 */
type JwksAttempt = {
  /**
   * Time the attempt started, in epoch milliseconds.
   */
  readonly attemptedAtMs: number;

  /**
   * Whether the last attempt failed.
   */
  readonly failed: boolean;

  /**
   * Time at which the record can be discarded, in epoch milliseconds.
   */
  readonly expiresAtMs: number;
};

/**
 * Describes any failure of a JWKS load without claim or token values.
 */
const jwksUnavailable = (cause: unknown) =>
  new JwksUnavailableError({ detail: sanitizeErrorCause(cause) });

/**
 * Wraps a failed key-set load in the `effect/jose` error channel, so it passes through key
 * resolution untouched and comes out as the same {@link JwksUnavailableError}.
 */
const unavailableAsJose = (error: JwksUnavailableError) =>
  new JoseError.JoseError({
    reason: new JoseError.KeySetUnavailable({ description: 'jwks_unavailable', cause: error }),
  });

/**
 * The shape of a JWKS document that is accepted: an object with a `keys` array of JSON objects.
 */
const JwksDocument = Schema.fromJsonString(
  Schema.Struct({
    /**
     * Published JSON Web Keys returned by the identity provider.
     */
    keys: Schema.Array(Schema.JsonObject),
  }),
);

/**
 * A JWKS body was too large or could not be read.
 */
class JwksBodyError extends Schema.TaggedError<JwksBodyError>()('JwksBodyError', {
  /**
   * `jwks_too_large`, or `jwks_unreadable` when the stream failed.
   */
  reason: Schema.Literals(['jwks_too_large', 'jwks_unreadable']),

  /**
   * Underlying stream failure, when any.
   */
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * Reads a response body as UTF-8 text, failing as soon as it crosses `maxBytes`.
 *
 * A declared `Content-Length` over the limit is refused without reading, and the stream is
 * cancelled when the running total crosses the limit or the fiber is interrupted (for instance by
 * the timeout), so an oversized or stalled body is never buffered in full.
 */
const readLimitedText = Effect.fnUntraced(function* (response: Response, maxBytes: number) {
  const declared = Number(response.headers.get('Content-Length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    yield* Effect.promise(
      () => response.body?.cancel().catch(() => undefined) ?? Promise.resolve(),
    );

    return yield* new JwksBodyError({ reason: 'jwks_too_large' });
  }

  const reader = response.body?.getReader();
  if (reader === undefined) {
    return '';
  }

  const cancel = Effect.promise(() => reader.cancel().catch(() => undefined));
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  yield* Effect.gen(function* () {
    for (;;) {
      const next = yield* Effect.tryPromise({
        try: () => reader.read(),
        catch: (cause) => new JwksBodyError({ reason: 'jwks_unreadable', cause }),
      });
      if (next.done) {
        return yield* Effect.void;
      }

      const rawChunk: unknown = next.value;
      if (!ArrayBuffer.isView(rawChunk)) {
        continue;
      }

      const chunk = new Uint8Array(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength);
      total += chunk.byteLength;
      if (total > maxBytes) {
        yield* cancel;

        return yield* new JwksBodyError({ reason: 'jwks_too_large' });
      }

      chunks.push(chunk);
    }
  }).pipe(Effect.onInterrupt(() => cancel));

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(bytes);
});

/**
 * Fetches and validates a JWKS document: https only, no redirects, bounded in time and size. Every
 * failure becomes a {@link JwksUnavailableError}.
 */
const fetchJwksDocument = Effect.fnUntraced(function* (
  http: IssuerHttp['Service'],
  jwksUri: string,
) {
  const url = yield* Effect.try({ try: () => new URL(jwksUri), catch: jwksUnavailable });
  if (url.protocol !== 'https:') {
    return yield* jwksUnavailable(new Error('jwks_uri_not_https'));
  }

  const response = yield* http
    .request(jwksUri, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(JWKS_TIMEOUT_MS),
    })
    .pipe(
      // Bound both the request and response body.
      Effect.timeout(JWKS_TIMEOUT_MS),
      Effect.mapError(jwksUnavailable),
    );
  // A 3xx lands here too: redirects are never followed.
  if (!response.ok) {
    return yield* jwksUnavailable(new Error(`jwks_http_${response.status}`));
  }

  const text = yield* readLimitedText(response, MAX_JWKS_BYTES).pipe(
    Effect.mapError((error) => jwksUnavailable(new Error(error.reason))),
  );
  // The parse error is dropped: it would quote a fragment of the document.
  const document = yield* Schema.decodeEffect(JwksDocument)(text).pipe(
    Effect.mapError(() => jwksUnavailable(new Error('jwks_invalid_document'))),
  );
  return yield* makeKeyResolver(document.keys);
});

/**
 * Decides, atomically, whether this request may start a fetch of the key set, and records the
 * attempt before any I/O happens, so concurrent requests and requests after a failure see it.
 */
const reserveJwksFetch = (
  attempts: Ref.Ref<ReadonlyMap<string, JwksAttempt>>,
  jwksUri: string,
  now: number,
  liveEntry: JwksEntry | undefined,
) =>
  Ref.modify(attempts, (entries): [boolean, ReadonlyMap<string, JwksAttempt>] => {
    const last = entries.get(jwksUri);
    const sinceAttempt = last === undefined ? Infinity : now - last.attemptedAtMs;
    const allowed =
      liveEntry === undefined
        ? last?.failed !== true || sinceAttempt >= JWKS_REFETCH_INTERVAL_MS
        : Math.min(now - liveEntry.fetchedAtMs, sinceAttempt) >= JWKS_REFETCH_INTERVAL_MS;
    if (!allowed) {
      return [false, entries];
    }

    return [
      true,
      withBoundedEntry(
        entries,
        jwksUri,
        {
          attemptedAtMs: now,
          failed: last?.failed ?? false,
          expiresAtMs: now + JWKS_REFETCH_INTERVAL_MS,
        },
        now,
      ),
    ];
  });

/**
 * Records the outcome of a reserved JWKS fetch.
 */
const recordJwksOutcome = (
  attempts: Ref.Ref<ReadonlyMap<string, JwksAttempt>>,
  jwksUri: string,
  now: number,
  failed: boolean,
) =>
  Ref.update(attempts, (entries) =>
    withBoundedEntry(
      entries,
      jwksUri,
      { attemptedAtMs: now, failed, expiresAtMs: now + JWKS_REFETCH_INTERVAL_MS },
      now,
    ),
  );

/**
 * Signing keys of identity providers, fetched from a JWKS URI.
 *
 * Only resolved key sets are cached (ten minutes) in a bounded cache owned by the layer. A cache
 * miss fetches per request; no pending fetch is shared, a failure is never cached, and a token with
 * an unknown key id refetches at most once per 30 seconds per URI, counted from the last fetch or
 * attempt, successful or not, and reserved before the request is made. A failed load is also not
 * retried for 30 seconds, while keys already cached keep being served. `Cache` is not used: it
 * would share in-flight fetches and keep failed lookups, and the behaviour above is pinned by
 * specs. The fetch is ours, not `Jwks.makeRemote` from `effect/jose`: that one needs to be handed a
 * client that never follows a redirect and answers only 200, and it rejects a whole document for
 * one odd key. Here `IssuerHttp` refuses redirects, any non-2xx answer fails the load, and keys
 * that cannot verify are dropped from the set.
 *
 * A JWKS is fetched through `IssuerHttp` (HTTPS only, configured issuer hosts, no redirects, 10
 * second timeout) and must be at most 256 KiB.
 */
export class Jwks extends Context.Service<
  Jwks,
  {
    /**
     * Returns the key resolver for a JWKS URI. Resolving a key reads the cache and fetches the set
     * when needed; a set that cannot be loaded fails with a {@link JwksUnavailableError} inside the
     * `effect/jose` error.
     */
    readonly resolver: (jwksUri: string) => Effect.Effect<KeyResolver>;
  }
>()('@tarlane/web/Jwks') {
  /**
   * Live layer with an empty cache.
   */
  static readonly layer: Layer.Layer<Jwks, never, IssuerHttp> = Layer.effect(
    Jwks,
    Effect.gen(function* () {
      const http = yield* IssuerHttp;
      const cache = yield* Ref.make<ReadonlyMap<string, JwksEntry>>(new Map());
      const attempts = yield* Ref.make<ReadonlyMap<string, JwksAttempt>>(new Map());

      /**
       * Resolves the key for one token, fetching the key set when needed. A key lookup failure is
       * kept as is; a failed or held-off fetch is a key-set error. Keys already cached keep being
       * served while refreshes are held off.
       */
      const resolve = Effect.fnUntraced(function* (
        jwksUri: string,
        clock: Clock.Clock,
        selection: KeySelection,
      ) {
        const now = yield* clock.currentTimeMillis;
        const cached = (yield* Ref.get(cache)).get(jwksUri);
        const live = cached !== undefined && cached.expiresAtMs > now ? cached : undefined;
        if (live !== undefined) {
          const found = yield* live.keys.resolve(selection).pipe(
            // An unknown key id may mean a rotation: refetch, but at most once per interval.
            Effect.catchIf(
              (error) => error.reason._tag === 'KeyNotFound',
              (error) =>
                reserveJwksFetch(attempts, jwksUri, now, live).pipe(
                  Effect.flatMap((reserved) =>
                    reserved ? Effect.succeed(null) : Effect.fail(error),
                  ),
                ),
            ),
          );
          if (found !== null) {
            return found;
          }
        } else if (!(yield* reserveJwksFetch(attempts, jwksUri, now, undefined))) {
          return yield* unavailableAsJose(
            new JwksUnavailableError({ detail: sanitizeErrorCause(new Error('jwks_retry_later')) }),
          );
        }

        const keys = yield* fetchJwksDocument(http, jwksUri).pipe(
          Effect.tapError(() => recordJwksOutcome(attempts, jwksUri, now, true)),
          Effect.mapError(unavailableAsJose),
        );
        yield* recordJwksOutcome(attempts, jwksUri, now, false);
        yield* Ref.update(cache, (entries) =>
          withBoundedEntry(
            entries,
            jwksUri,
            { expiresAtMs: now + JWKS_TTL_MS, fetchedAtMs: now, keys },
            now,
          ),
        );

        return yield* keys.resolve(selection);
      });

      return Jwks.of({
        resolver: Effect.fn('Jwks.resolver')(function* (jwksUri) {
          // The cache runs on the live clock even when a verification is pinned to another
          // instant, and lookups run in the context the resolver was made in.
          const clock = yield* Clock.Clock;
          const context = yield* Effect.context();

          return {
            resolve: (selection) =>
              resolve(jwksUri, clock, selection).pipe(Effect.provide(context)),
          };
        }),
      });
    }),
  );
}

import { Clock, Context, Duration, Effect, Layer, Option, Predicate, Result, Schema } from 'effect';
import { SecureRandom, Signature } from 'effect/crypto';
import { Base64Url } from 'effect/encoding';
import { JoseError, Jwks as JoseJwks, Jwt } from 'effect/jose';

import type { KeyResolver } from './jwks.server.ts';

import { sanitizeErrorCause } from './error-cause.server.ts';
import { Jwks, JwksUnavailableError, makeKeyResolver } from './jwks.server.ts';
import { SanitizedErrorCauseSchema } from './login-error.server.ts';

export { Jwks, JwksUnavailableError, makeKeyResolver };
export type { KeyResolver };

/**
 * Event member that identifies an OpenID Connect Back-Channel Logout token.
 */
export const BACKCHANNEL_LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout';

/**
 * Token type Okta sets on Global Token Revocation request tokens.
 */
export const GLOBAL_TOKEN_REVOCATION_TYPE = 'global-token-revocation+jwt';

/**
 * Allowed clock difference in seconds between the identity provider and this worker.
 */
const CLOCK_TOLERANCE_SECONDS = 60;

/**
 * Longest logout or revocation token accepted, in characters, checked before any parsing.
 */
export const MAX_LOGOUT_TOKEN_LENGTH = 8192;

/**
 * Longest single dot-separated segment of a token, in characters.
 */
export const MAX_LOGOUT_TOKEN_SEGMENT_LENGTH = 4096;

/**
 * Number of dot-separated parts in a compact JWS, the form of a signed token.
 */
const COMPACT_JWS_PART_COUNT = 3;

/**
 * Number of dot-separated parts in a compact JWE, the form of an encrypted token.
 */
const COMPACT_JWE_PART_COUNT = 5;

/**
 * Longest `reason.message` copied into a rejection's sanitized detail, in characters.
 */
const MAX_REJECTION_MESSAGE_LENGTH = 200;

/**
 * Longest age accepted for an Auth0 logout token, in minutes.
 */
const AUTH0_LOGOUT_TOKEN_MAX_AGE_MINUTES = 5;

/**
 * Longest age accepted for an Okta revocation request token, in minutes.
 */
const OKTA_REVOCATION_TOKEN_MAX_AGE_MINUTES = 10;

/**
 * Nanoseconds per millisecond for pinned test clocks.
 */
const NANOS_PER_MILLISECOND = 1_000_000n;

/**
 * Verified claims shared by logout and revocation tokens.
 */
export type VerifiedLogoutClaims = {
  /**
   * Unique token identifier used for replay protection.
   */
  jti: string;

  /**
   * Unix timestamp when the token was issued.
   */
  iat: number;

  /**
   * Unix timestamp at which the token expires and stops being valid.
   */
  exp: number;

  /**
   * Subject claim, or null when the token has none.
   */
  sub: string | null;

  /**
   * Identity provider session identifier, or null when the token has none.
   */
  sid: string | null;
};

/**
 * A logout token failed verification. It carries only a short machine-readable reason, never claim
 * values.
 */
export class LogoutTokenError extends Schema.TaggedError<LogoutTokenError>()('LogoutTokenError', {
  /**
   * Machine-readable reason recorded in warning logs: `invalid_alg`, `invalid_typ`,
   * `verification_failed`, `missing_logout_event`, `nonce_present`, `missing_sub_and_sid`,
   * `invalid_subject` or `invalid_claims`.
   */
  reason: Schema.String,

  /**
   * Sanitized description of the underlying verification error, when any.
   */
  detail: Schema.NullOr(SanitizedErrorCauseSchema),
}) {
  /**
   * The machine-readable reason, which is also the error message.
   */
  override get message(): string {
    return this.reason;
  }
}

/**
 * Which kind of token a header is checked for.
 */
export type LogoutTokenKind = 'auth0' | 'okta';

/**
 * JSON object decoder for unverified protected headers.
 */
const decodeProtectedHeaderJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.JsonObject),
);

/**
 * Reads the protected header of a compact token without checking anything but its shape, to choose
 * the reason a token is rejected for. Nothing read here is trusted: the token is verified
 * separately.
 */
const readProtectedHeader = (token: string): Schema.JsonObject | null => {
  const parts = token.split('.');
  const isCompactToken =
    parts.length === COMPACT_JWS_PART_COUNT || parts.length === COMPACT_JWE_PART_COUNT;
  const encoded = isCompactToken ? parts[0] : undefined;
  if (encoded === undefined || encoded === '') {
    return null;
  }

  const bytes = Base64Url.decode(encoded);
  if (Result.isFailure(bytes)) {
    return null;
  }

  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.success);
    return Option.getOrNull(decodeProtectedHeaderJson(text));
  } catch {
    return null;
  }
};

/**
 * Checks a token without any network access: it must be at most {@link MAX_LOGOUT_TOKEN_LENGTH}
 * characters with segments of at most {@link MAX_LOGOUT_TOKEN_SEGMENT_LENGTH}, its protected header
 * must parse, use RS256 and carry an accepted `typ`. Auth0 tokens may omit `typ` or use `JWT` or
 * `logout+jwt`; Okta tokens must use `global-token-revocation+jwt`.
 */
export const assertLogoutTokenHeader = Effect.fnUntraced(function* (
  token: string,
  kind: LogoutTokenKind,
) {
  // Bounds the work of every later step; real tokens are around a kilobyte.
  if (
    token.length > MAX_LOGOUT_TOKEN_LENGTH ||
    token.split('.').some((part) => part.length > MAX_LOGOUT_TOKEN_SEGMENT_LENGTH)
  ) {
    return yield* new LogoutTokenError({ reason: 'verification_failed', detail: null });
  }

  const header = readProtectedHeader(token);
  if (header === null) {
    return yield* new LogoutTokenError({ reason: 'verification_failed', detail: null });
  }

  // Rejects unsigned and HMAC tokens before key lookup. The verification pins the algorithm
  // again.
  if (header.alg !== 'RS256') {
    return yield* new LogoutTokenError({ reason: 'invalid_alg', detail: null });
  }

  const type = typeof header.typ === 'string' ? header.typ.toLowerCase() : null;
  const accepted =
    kind === 'okta'
      ? type === GLOBAL_TOKEN_REVOCATION_TYPE
      : header.typ === undefined || type === 'jwt' || type === 'logout+jwt';
  if (!accepted) {
    return yield* new LogoutTokenError({ reason: 'invalid_typ', detail: null });
  }

  return yield* Effect.void;
});

/**
 * The `events` claim of a back-channel logout token: an object whose logout event member is a JSON
 * object (OpenID Connect Back-Channel Logout 1.0, 2.4); an array is not an object.
 */
const LogoutEvents = Schema.Struct({
  /**
   * Required OpenID Connect Back-Channel Logout event object.
   */
  [BACKCHANNEL_LOGOUT_EVENT]: Schema.Record(Schema.String, Schema.Unknown).check(
    Schema.makeFilter((value: unknown) => !Array.isArray(value)),
  ),
});

/**
 * Whether the `events` claim carries the back-channel logout event as a JSON object.
 */
const hasLogoutEvent = Schema.is(LogoutEvents);

/**
 * Inputs for verifying an Auth0 back-channel logout token.
 */
export type Auth0LogoutTokenInput = {
  /**
   * Compact JWT from the `logout_token` form field.
   */
  token: string;

  /**
   * Exact Auth0 issuer, including the trailing slash.
   */
  issuer: string;

  /**
   * Auth0 application client id, which must be an audience.
   */
  clientId: string;

  /**
   * Signing key resolver for the tenant JWKS.
   */
  keys: KeyResolver;

  /**
   * Verification time override for tests.
   */
  now?: Date;
};

/**
 * Verifies an OpenID Connect Back-Channel Logout token issued by Auth0.
 *
 * Requires an RS256 signature, the exact issuer, the client id as audience, the back-channel logout
 * event, no `nonce`, a `jti`, and a `sub` or `sid`.
 */
export const verifyAuth0LogoutToken = Effect.fn('LogoutToken.verifyAuth0LogoutToken')(function* (
  input: Auth0LogoutTokenInput,
) {
  yield* assertLogoutTokenHeader(input.token, 'auth0');
  const payload = yield* verifyJwt({
    token: input.token,
    keys: input.keys,
    now: input.now,
    kind: 'auth0',
    policy: {
      issuer: input.issuer,
      audience: input.clientId,
      maxTokenAge: Duration.minutes(AUTH0_LOGOUT_TOKEN_MAX_AGE_MINUTES),
      requiredClaims: ['iss', 'aud', 'iat', 'exp', 'jti'],
    },
  });
  const events = payload.events;
  if (!Predicate.isObject(events) || !hasLogoutEvent(events)) {
    return yield* new LogoutTokenError({ reason: 'missing_logout_event', detail: null });
  }

  if ('nonce' in payload) {
    return yield* new LogoutTokenError({ reason: 'nonce_present', detail: null });
  }

  const claims = yield* readClaims(payload);
  if (claims.sub === null && claims.sid === null) {
    return yield* new LogoutTokenError({ reason: 'missing_sub_and_sid', detail: null });
  }

  return claims;
});

/**
 * Inputs for verifying an Okta Global Token Revocation request token.
 */
export type OktaRevocationTokenInput = {
  /**
   * Compact JWT from the bearer authorization header.
   */
  token: string;

  /**
   * Exact Okta org issuer that signs the request.
   */
  issuer: string;

  /**
   * Exact endpoint URL registered in Okta, which must be the audience.
   */
  endpointUrl: string;

  /**
   * Okta OIDC application client id, which must be the subject.
   */
  clientId: string;

  /**
   * Signing key resolver for the org JWKS.
   */
  keys: KeyResolver;

  /**
   * Verification time override for tests.
   */
  now?: Date;
};

/**
 * Verifies the signed JWT Okta sends to authenticate a Global Token Revocation request.
 *
 * Requires an RS256 signature, the `global-token-revocation+jwt` type, the exact issuer, the
 * endpoint URL as audience, the client id as subject, and a `jti`.
 */
export const verifyOktaRevocationToken = Effect.fn('LogoutToken.verifyOktaRevocationToken')(
  function* (input: OktaRevocationTokenInput) {
    yield* assertLogoutTokenHeader(input.token, 'okta');
    const payload = yield* verifyJwt({
      token: input.token,
      keys: input.keys,
      now: input.now,
      kind: 'okta',
      policy: {
        issuer: input.issuer,
        audience: input.endpointUrl,
        maxTokenAge: Duration.minutes(OKTA_REVOCATION_TOKEN_MAX_AGE_MINUTES),
        requiredClaims: ['iss', 'aud', 'iat', 'exp', 'jti', 'sub'],
      },
    });
    if (payload.sub !== input.clientId) {
      return yield* new LogoutTokenError({ reason: 'invalid_subject', detail: null });
    }

    return yield* readClaims(payload);
  },
);

/**
 * `Signature` over `crypto.subtle`, which the verification of an RS256 token needs.
 */
const signatureLayer = Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

/**
 * Builds a `Signature` service instance over Web Crypto without invoking `Effect.provide` with a
 * layer inside a helper.
 */
const webCryptoSignature = Effect.scoped(
  Layer.build(signatureLayer).pipe(Effect.map(Context.get(Signature.Signature))),
);

/**
 * Describes a rejection of the library without claim or token values: the kind of failure and its
 * fixed message.
 */
const describeRejection = (reason: JoseError.JoseErrorReason) => ({
  name: reason._tag,
  code: null,
  message: reason.message.slice(0, MAX_REJECTION_MESSAGE_LENGTH),
});

/**
 * Maps a failure of the library to a sanitized error. Key-set problems are the issuer's or the
 * network's fault, not the token's, and surface as {@link JwksUnavailableError}; any other problem
 * rejects the token.
 */
const toRejection = (kind: LogoutTokenKind, error: JoseError.JoseError | Schema.SchemaError) => {
  if (!JoseError.isJoseError(error)) {
    return new LogoutTokenError({
      reason: 'verification_failed',
      detail: sanitizeErrorCause(error),
    });
  }

  const reason = error.reason;
  if (reason._tag === 'KeySetUnavailable') {
    return Schema.is(JwksUnavailableError)(reason.cause)
      ? reason.cause
      : new JwksUnavailableError({ detail: describeRejection(reason) });
  }

  // The library checks the type of the registered claims. This module reads the other claims one
  // by one.
  if (reason._tag === 'ClaimValidationFailed' && reason.reason === 'invalid') {
    if (reason.claim === 'jti') {
      return new LogoutTokenError({ reason: 'invalid_claims', detail: null });
    }

    if (reason.claim === 'sub') {
      return new LogoutTokenError({
        reason: kind === 'okta' ? 'invalid_subject' : 'invalid_claims',
        detail: null,
      });
    }
  }

  return new LogoutTokenError({ reason: 'verification_failed', detail: describeRejection(reason) });
};

/**
 * Pins the clock a verification reads to one instant, or leaves it alone.
 */
const atInstant =
  (at: Date | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
    if (at === undefined) {
      return effect;
    }

    const millis = at.getTime();
    const nanos = BigInt(millis) * NANOS_PER_MILLISECOND;
    return Clock.clockWith((clock) =>
      effect.pipe(
        Effect.provideService(Clock.Clock, {
          currentTimeMillisUnsafe: () => millis,
          currentTimeMillis: Effect.succeed(millis),
          currentTimeNanosUnsafe: () => nanos,
          currentTimeNanos: Effect.succeed(nanos),
          monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: clock.monotonicTimeNanos,
          sleep: (duration) => clock.sleep(duration),
        }),
      ),
    );
  };

/**
 * Inputs for verifying a compact RS256 logout or revocation token.
 */
type VerifyJwtInput = {
  /**
   * Compact JWT string to verify.
   */
  token: string;

  /**
   * Signing key resolver for the issuer JWKS.
   */
  keys: KeyResolver;

  /**
   * Optional verification timestamp override.
   */
  now: Date | undefined;

  /**
   * Provider kind used for provider-specific claim error mapping.
   */
  kind: LogoutTokenKind;

  /**
   * Registered claim verification policy.
   */
  policy: Pick<
    Jwt.VerifyWithKeySetOptions,
    'issuer' | 'audience' | 'maxTokenAge' | 'requiredClaims'
  >;
};

/**
 * Any JSON object: the claims are read one by one afterwards so each failure keeps its own reason.
 */
const AnyClaims = Schema.Record(Schema.String, Schema.Unknown);

/**
 * Verified JWT payload shape inspected by {@link readClaims}.
 */
type LogoutClaimSet = {
  /**
   * Token identifier claim.
   */
  readonly jti?: unknown;

  /**
   * Issued-at claim.
   */
  readonly iat?: unknown;

  /**
   * Expiration claim.
   */
  readonly exp?: unknown;

  /**
   * Subject claim.
   */
  readonly sub?: unknown;

  /**
   * Session identifier claim.
   */
  readonly sid?: unknown;
};

/**
 * Verifies an RS256 JWT with `effect/jose`: signature, `exp`, `nbf`, `iss`, `aud` and the age of
 * `iat`. Returns the claims as a plain object.
 */
const verifyJwt = Effect.fnUntraced(function* (input: VerifyJwtInput) {
  const signature = yield* webCryptoSignature;
  const verified = yield* Jwt.verifyWithKeySet(AnyClaims, input.token, {
    ...input.policy,
    algorithms: ['RS256'],
    clockTolerance: Duration.seconds(CLOCK_TOLERANCE_SECONDS),
  }).pipe(
    Effect.provideService(JoseJwks.Jwks, input.keys),
    Effect.provideService(Signature.Signature, signature),
    atInstant(input.now),
    Effect.mapError((error) => toRejection(input.kind, error)),
  );
  return verified.claims;
});

/**
 * Reads the claims every accepted token must carry after signature verification.
 */
const readClaims = Effect.fnUntraced(function* (payload: LogoutClaimSet) {
  const { jti, iat, exp, sub, sid } = payload;
  if (typeof jti !== 'string' || jti === '' || typeof iat !== 'number' || typeof exp !== 'number') {
    return yield* new LogoutTokenError({ reason: 'invalid_claims', detail: null });
  }

  if (
    (sub !== undefined && (typeof sub !== 'string' || sub === '')) ||
    (sid !== undefined && (typeof sid !== 'string' || sid === ''))
  ) {
    return yield* new LogoutTokenError({ reason: 'invalid_claims', detail: null });
  }

  return { jti, iat, exp, sub: sub ?? null, sid: sid ?? null } satisfies VerifiedLogoutClaims;
});

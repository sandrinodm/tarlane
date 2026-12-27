import type { WorkloadProviderAdapter } from '@tarlane/trusted-publishing';

import { detectWorkloadProviderByIssuer } from '@tarlane/trusted-publishing';
import { Cause, Effect, Result } from 'effect';
import { Base64Url } from 'effect/encoding';

import type { JsonRecord } from '../runtime/json.ts';
import type { JwksFetch, SupportedAlgorithm } from './keys.ts';

import { isJsonRecord } from '../runtime/json.ts';
import { unixSeconds } from '../runtime/time.ts';
import { splitCompactOidcJwt } from './compact-jwt.ts';
import {
  decodeJsonText,
  MALFORMED_TOKEN_REASON,
  OidcJwtError,
  OidcKeys,
  SUPPORTED_ALGORITHMS,
} from './keys.ts';

export { OidcKeys, TRUSTED_ISSUER_HOSTS, trustedIssuerHost } from './keys.ts';
export type { JwksFetch, SigningKeyRequest } from './keys.ts';

/**
 * Whether a header `alg` value is one of {@link SUPPORTED_ALGORITHMS}.
 */
const isSupportedAlgorithm = (value: unknown): value is SupportedAlgorithm =>
  SUPPORTED_ALGORITHMS.some((algorithm) => algorithm === value);

/**
 * Operational limit used by trusted publisher OIDC JWT verification. The constant makes size,
 * expiry, and pagination behavior explicit.
 */
export const DEFAULT_CLOCK_SKEW_SECONDS = 60;

/**
 * The characters allowed in unpadded base64url text.
 */
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * Sentinel returned by optional claim readers when a claim is present with an invalid type.
 */
const INVALID_CLAIM = Symbol('invalid');

/**
 * Verified OIDC JWT identity and original claim payload.
 *
 * The normalized fields are the claims required for trusted publishing, while `claims` preserves
 * provider-specific assertions for matching and audit.
 */
export type VerifiedOidcJwt = {
  /**
   * OIDC issuer URL associated with a trusted publisher token. This field is part of trusted
   * publisher OIDC JWT verification.
   */
  issuer: string;

  /**
   * Provider subject claim used in-memory for matching or hashing. This field is part of trusted
   * publisher OIDC JWT verification.
   */
  subject: string;

  /**
   * OIDC audience value expected by the registry. This field is part of trusted publisher OIDC JWT
   * verification.
   */
  audience: string | Array<string>;

  /**
   * Unix timestamp when the provider assertion expires.
   *
   * Exchange rejects tokens outside the configured clock-skew window.
   */
  expiresAt: number;

  /**
   * Unix timestamp when the provider issued the assertion.
   *
   * Future-issued tokens are rejected beyond the clock-skew allowance.
   */
  issuedAt: number | null;

  /**
   * Unix timestamp before which the assertion must not be accepted.
   *
   * Providers may omit this claim, in which case verification stores `null`.
   */
  notBefore: number | null;

  /**
   * Optional JWT identifier used for provider replay protection.
   *
   * Providers may require this claim. When omitted by providers that allow it, the normalized value
   * is `null`.
   */
  jwtId: string | null;

  /**
   * Provider-specific OIDC claims used by adapter matching. This field is part of trusted publisher
   * OIDC JWT verification.
   */
  claims: JsonRecord;
};

/**
 * Validated JWT header fields required for signing key selection.
 */
type ValidatedJwtHeader = {
  /**
   * Verified signature algorithm (`ES256` or `RS256`).
   */
  readonly alg: SupportedAlgorithm;

  /**
   * Non-empty key identifier from the JOSE header.
   */
  readonly kid: string;
};

/**
 * Verifies a compact OIDC JWT using issuer discovery and JWKS signing keys.
 *
 * The verifier supports ES256 and RS256, checks the signature with `effect/jose` over Web Crypto,
 * validates the issuer, subject, audience, expiry, and optional not-before time before it looks for
 * a key, and never performs live network calls when a test supplies `fetchJwks`.
 */
export const verifyOidcJwt = Effect.fn('verifyOidcJwt')(
  function* (
    token: string,
    options: {
      expectedAudience: string;
      nowSeconds?: number;
      clockSkewSeconds?: number;
      fetchJwks?: JwksFetch;
      cacheKey?: string;
    },
  ) {
    const parts = splitCompactOidcJwt(token);
    if (parts === null) {
      return yield* new OidcJwtError({ reason: MALFORMED_TOKEN_REASON });
    }

    const [encodedHeader, encodedPayload] = parts;
    const header = yield* decodeSegment(encodedHeader);
    const claims = yield* decodeSegment(encodedPayload);
    if (!isJsonRecord(header) || !isJsonRecord(claims)) {
      return yield* new OidcJwtError({ reason: MALFORMED_TOKEN_REASON });
    }

    const jwtHeader = yield* validateJwtHeader(header);
    const requiredClaims = yield* validateRequiredClaims(claims, options.expectedAudience);
    const provider = detectWorkloadProviderByIssuer(requiredClaims.issuer);
    if (provider === null) {
      return yield* new OidcJwtError({ reason: 'unsupported issuer' });
    }

    const now = options.nowSeconds ?? (yield* unixSeconds);
    const clockSkewSeconds = options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
    const temporalAndId = yield* validateTemporalAndIdClaims({
      claims,
      provider,
      expiresAt: requiredClaims.expiresAt,
      now,
      clockSkewSeconds,
    });
    const oidcKeys = yield* OidcKeys;
    // The signature segment and the rest of the compact form are checked together here, after every
    // cheap claim check above, so a bad token never costs more than the key lookup and never
    // caches an imported key before the signature verifies.
    yield* oidcKeys.verifyToken(
      {
        provider,
        issuer: requiredClaims.issuer,
        kid: jwtHeader.kid,
        alg: jwtHeader.alg,
        fetchJwks: options.fetchJwks,
        cacheKey: options.cacheKey,
      },
      token,
    );

    return {
      issuer: requiredClaims.issuer,
      subject: requiredClaims.subject,
      audience: requiredClaims.audience,
      expiresAt: requiredClaims.expiresAt,
      issuedAt: temporalAndId.issuedAt,
      notBefore: temporalAndId.notBefore,
      jwtId: temporalAndId.jwtId,
      claims,
    } satisfies VerifiedOidcJwt;
  },
  // Unexpected crypto or decoding defects still fail closed as a malformed token.
  Effect.catchDefect((defect) =>
    Effect.logWarning('oidc token verification hit an unexpected defect', Cause.die(defect)).pipe(
      Effect.annotateLogs({ event: 'npm.oidc.verification_defect' }),
      Effect.andThen(Effect.fail(new OidcJwtError({ reason: MALFORMED_TOKEN_REASON }))),
    ),
  ),
);

/**
 * Validates the JOSE header's algorithm and key identifier.
 */
const validateJwtHeader = Effect.fnUntraced(function* (header: JsonRecord) {
  if (!isSupportedAlgorithm(header.alg)) {
    return yield* new OidcJwtError({ reason: 'unsupported algorithm' });
  }

  if (typeof header.kid !== 'string' || header.kid.length === 0) {
    return yield* new OidcJwtError({ reason: 'missing key id' });
  }

  return { alg: header.alg, kid: header.kid } satisfies ValidatedJwtHeader;
});

/**
 * Validates `exp`, `iat`, `nbf`, and `jti` claims in the verifier's canonical error order.
 */
const validateTemporalAndIdClaims = Effect.fnUntraced(function* (input: {
  claims: JsonRecord;
  provider: Pick<WorkloadProviderAdapter, 'requiresJwtId'>;
  expiresAt: number;
  now: number;
  clockSkewSeconds: number;
}) {
  const { claims, provider, expiresAt, now, clockSkewSeconds } = input;
  if (expiresAt <= now - clockSkewSeconds) {
    return yield* new OidcJwtError({ reason: 'expired token' });
  }

  const issuedAt = readOptionalNumericClaim(claims.iat);
  if (issuedAt === INVALID_CLAIM) {
    return yield* new OidcJwtError({ reason: 'invalid issued at' });
  }

  const notBefore = readOptionalNumericClaim(claims.nbf);
  if (notBefore === INVALID_CLAIM) {
    return yield* new OidcJwtError({ reason: 'invalid not before' });
  }

  if (notBefore !== null && notBefore > now + clockSkewSeconds) {
    return yield* new OidcJwtError({ reason: 'token not active' });
  }

  if (issuedAt !== null && issuedAt > now + clockSkewSeconds) {
    return yield* new OidcJwtError({ reason: 'future issued at' });
  }

  const jwtId = readOptionalJwtId(claims.jti);
  if (jwtId === INVALID_CLAIM) {
    return yield* new OidcJwtError({ reason: 'invalid jwt id' });
  }

  if (provider.requiresJwtId && jwtId === null) {
    return yield* new OidcJwtError({ reason: 'missing jwt id' });
  }

  return { issuedAt, notBefore, jwtId };
});

/**
 * Decodes one base64url JSON segment, failing as a malformed token.
 */
const decodeSegment = Effect.fnUntraced(function* (value: string) {
  const bytes = decodeBase64Url(value);
  if (bytes === null) {
    return yield* new OidcJwtError({ reason: MALFORMED_TOKEN_REASON });
  }

  return yield* decodeJsonText(new TextDecoder().decode(bytes)).pipe(
    Effect.mapError(() => new OidcJwtError({ reason: MALFORMED_TOKEN_REASON })),
  );
});

/**
 * Checks the claims every OIDC token needs (issuer, subject, audience and expiry), in that order,
 * and fails with the first problem found.
 */
const validateRequiredClaims = Effect.fnUntraced(function* (
  claims: JsonRecord,
  expectedAudience: string,
) {
  if (!isNonEmptyString(claims.iss)) {
    return yield* new OidcJwtError({ reason: 'invalid issuer' });
  }

  if (!isNonEmptyString(claims.sub)) {
    return yield* new OidcJwtError({ reason: 'invalid subject' });
  }

  if (!audienceContains(claims.aud, expectedAudience)) {
    return yield* new OidcJwtError({ reason: 'invalid audience' });
  }

  if (!isNumericDate(claims.exp)) {
    return yield* new OidcJwtError({ reason: 'invalid expiry' });
  }

  return { issuer: claims.iss, subject: claims.sub, audience: claims.aud, expiresAt: claims.exp };
});

/**
 * Decodes unpadded base64url into bytes, or null when the text is not valid base64url.
 */
function decodeBase64Url(value: string): Uint8Array | null {
  if (!BASE64URL_PATTERN.test(value)) {
    return null;
  }

  const bytes = Base64Url.decode(value);
  return Result.isSuccess(bytes) ? bytes.success : null;
}

/**
 * Provides audience Contains behavior for trusted publisher OIDC JWT verification. The comment
 * records why this helper exists at the registry compatibility boundary.
 */
function audienceContains(
  audience: unknown,
  expectedAudience: string,
): audience is string | Array<string> {
  if (typeof audience === 'string') {
    return audience === expectedAudience;
  }

  return (
    Array.isArray(audience) &&
    audience.every(isNonEmptyString) &&
    audience.includes(expectedAudience)
  );
}

/**
 * Reads Optional Numeric Claim for trusted publisher OIDC JWT verification. The helper keeps
 * request and storage boundary handling in one place.
 */
function readOptionalNumericClaim(value: unknown): number | null | typeof INVALID_CLAIM {
  if (value === undefined) {
    return null;
  }

  return isNumericDate(value) ? value : INVALID_CLAIM;
}

/**
 * Reads Optional Jwt Id for trusted publisher OIDC JWT verification. The helper keeps request and
 * storage boundary handling in one place.
 */
function readOptionalJwtId(value: unknown): string | null | typeof INVALID_CLAIM {
  if (value === undefined) {
    return null;
  }

  return isNonEmptyString(value) ? value : INVALID_CLAIM;
}

/**
 * Checks Numeric Date for trusted publisher OIDC JWT verification. The predicate keeps
 * compatibility edge cases explicit at the call site.
 */
function isNumericDate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Checks Non Empty String for trusted publisher OIDC JWT verification. The predicate keeps
 * compatibility edge cases explicit at the call site.
 */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

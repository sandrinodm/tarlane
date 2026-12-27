import type { WorkloadProviderAdapter } from '@tarlane/trusted-publishing';

/**
 * The OIDC JWT verifier as it was written before the move to `effect/jose`, kept as the oracle of
 * the differential spec with its runtime verification semantics preserved intact.
 */
import { detectWorkloadProviderByIssuer } from '@tarlane/trusted-publishing';
import { Cause, Effect } from 'effect';

import type { JsonRecord } from '../../runtime/json.ts';

import { isJsonRecord } from '../../runtime/json.ts';
import { unixSeconds } from '../../runtime/time.ts';
import {
  decodeJsonText,
  MALFORMED_TOKEN_REASON,
  OidcJwtError,
  OidcKeys,
} from './jwt-reference-keys.ts';

export { OidcKeys } from './jwt-reference-keys.ts';

/**
 * Configuration constant for trusted publisher OIDC JWT verification.
 */
const SUPPORTED_ALGORITHMS = new Set(['ES256', 'RS256']);

/**
 * Operational limit used by trusted publisher OIDC JWT verification.
 */
const DEFAULT_CLOCK_SKEW_SECONDS = 60;

/**
 * Maximum accepted compact OIDC JWT length.
 */
const MAX_OIDC_JWT_LENGTH = 8192;

/**
 * Maximum accepted encoded compact JWT segment length.
 */
const MAX_OIDC_JWT_SEGMENT_LENGTH = 4096;

/**
 * A compact JWT has three dot-separated segments: header, payload and signature.
 */
const COMPACT_JWT_SEGMENT_COUNT = 3;

/**
 * The characters allowed in unpadded base64url text.
 */
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * Base64 text is padded with `=` to a multiple of this many characters.
 */
const BASE64_GROUP_LENGTH = 4;

/**
 * Sentinel returned by optional claim readers when a claim is present with an invalid type.
 */
const INVALID_CLAIM = Symbol('invalid');

/**
 * Verified OIDC JWT identity and original claim payload.
 */
type VerifiedOidcJwt = {
  /**
   * OIDC issuer URL associated with a trusted publisher token.
   */
  issuer: string;

  /**
   * Provider subject claim used in-memory for matching or hashing.
   */
  subject: string;

  /**
   * OIDC audience value expected by the registry.
   */
  audience: string | Array<string>;

  /**
   * Unix timestamp when the provider assertion expires.
   */
  expiresAt: number;

  /**
   * Unix timestamp when the provider issued the assertion.
   */
  issuedAt: number | null;

  /**
   * Unix timestamp before which the assertion must not be accepted.
   */
  notBefore: number | null;

  /**
   * Optional JWT identifier used for provider replay protection.
   */
  jwtId: string | null;

  /**
   * Provider-specific OIDC claims used by adapter matching.
   */
  claims: JsonRecord;
};

/**
 * Verifies a compact OIDC JWT using issuer discovery and JWKS signing keys.
 */
export const verifyOidcJwt = Effect.fn('verifyOidcJwt')(
  function* (
    token: string,
    options: {
      expectedAudience: string;
      nowSeconds?: number;
      clockSkewSeconds?: number;
      fetchJwks?: typeof fetch;
      cacheKey?: string;
    },
  ) {
    const parts = splitReferenceJwt(token);
    if (parts === null) {
      return yield* new OidcJwtError({ reason: MALFORMED_TOKEN_REASON });
    }

    const [encodedHeader, encodedPayload, encodedSignature] = parts;
    const header = yield* decodeSegment(encodedHeader);
    const claims = yield* decodeSegment(encodedPayload);
    if (!isJsonRecord(header) || !isJsonRecord(claims)) {
      return yield* new OidcJwtError({ reason: MALFORMED_TOKEN_REASON });
    }

    const { alg, kid } = yield* validateHeader(header);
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
    const key = yield* oidcKeys.keyFor({
      provider,
      issuer: requiredClaims.issuer,
      kid,
      alg,
      fetchJwks: options.fetchJwks,
      cacheKey: options.cacheKey,
    });
    if (key === null) {
      return yield* new OidcJwtError({ reason: 'signing key unavailable' });
    }

    const signature = decodeBase64Url(encodedSignature);
    if (signature === null) {
      return yield* new OidcJwtError({ reason: MALFORMED_TOKEN_REASON });
    }

    const verified = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.verify(
          verificationAlgorithm(alg),
          key,
          signature,
          new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
        ),
      catch: () => new OidcJwtError({ reason: MALFORMED_TOKEN_REASON }),
    });
    if (!verified) {
      return yield* new OidcJwtError({ reason: 'invalid signature' });
    }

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
 * Splits a compact JWT into its three segments while enforcing length bounds.
 */
function splitReferenceJwt(token: string): [string, string, string] | null {
  if (token.length > MAX_OIDC_JWT_LENGTH) {
    return null;
  }

  const parts = token.split('.');
  if (
    parts.length !== COMPACT_JWT_SEGMENT_COUNT ||
    parts.some((part) => part.length === 0 || part.length > MAX_OIDC_JWT_SEGMENT_LENGTH)
  ) {
    return null;
  }

  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  if (
    encodedHeader === undefined ||
    encodedPayload === undefined ||
    encodedSignature === undefined
  ) {
    return null;
  }

  return [encodedHeader, encodedPayload, encodedSignature];
}

/**
 * Validates the JOSE header's algorithm and key identifier.
 */
const validateHeader = Effect.fnUntraced(function* (header: JsonRecord) {
  const alg = header.alg;
  if (typeof alg !== 'string' || !SUPPORTED_ALGORITHMS.has(alg)) {
    return yield* new OidcJwtError({ reason: 'unsupported algorithm' });
  }

  const kid = header.kid;
  if (typeof kid !== 'string' || kid.length === 0) {
    return yield* new OidcJwtError({ reason: 'missing key id' });
  }

  return { alg, kid };
});

/**
 * Validates `exp`, `iat`, `nbf`, and `jti` claims in the reference verifier's exact order.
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
 * Provides Web Crypto `verify` algorithm parameters for `ES256` and `RS256`.
 */
function verificationAlgorithm(alg: string): Parameters<typeof crypto.subtle.verify>[0] {
  if (alg === 'ES256') {
    return { name: 'ECDSA', hash: 'SHA-256' };
  }

  return { name: 'RSASSA-PKCS1-v1_5' };
}

/**
 * Decodes unpadded base64url into bytes, or null when the text is not valid base64url.
 */
function decodeBase64Url(value: string): Uint8Array | null {
  if (!BASE64URL_PATTERN.test(value)) {
    return null;
  }

  const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
  const padding =
    (BASE64_GROUP_LENGTH - (base64.length % BASE64_GROUP_LENGTH)) % BASE64_GROUP_LENGTH;
  const padded = base64.padEnd(base64.length + padding, '=');
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    return null;
  }

  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

/**
 * Checks whether an audience claim matches `expectedAudience`.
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
 * Reads an optional numeric date claim.
 */
function readOptionalNumericClaim(value: unknown): number | null | typeof INVALID_CLAIM {
  if (value === undefined) {
    return null;
  }

  return isNumericDate(value) ? value : INVALID_CLAIM;
}

/**
 * Reads an optional JWT ID claim.
 */
function readOptionalJwtId(value: unknown): string | null | typeof INVALID_CLAIM {
  if (value === undefined) {
    return null;
  }

  return isNonEmptyString(value) ? value : INVALID_CLAIM;
}

/**
 * Checks whether a value is a finite number.
 */
function isNumericDate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Checks whether a value is a non-empty string.
 */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

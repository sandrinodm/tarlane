import type { WorkloadProviderId } from '@tarlane/trusted-publishing';

import { Hashing } from '@tarlane/crypto';
import { Database } from '@tarlane/db/d1';
import {
  detectWorkloadProviderByIssuer,
  hasVercelDefaultAudience,
} from '@tarlane/trusted-publishing';
import { Effect, Option, Schema } from 'effect';

import type { JwksFetch, VerifiedOidcJwt } from './jwt.ts';

import { isJsonRecord } from '../runtime/json.ts';
import { splitCompactOidcJwt } from './compact-jwt.ts';

/**
 * Npm-compatible message returned when OIDC exchange authorization fails.
 */
const UNAUTHORIZED_MESSAGE = 'OIDC token exchange error - unauthorized';

/**
 * Npm-compatible message returned when persistence fails during exchange.
 */
const INTERNAL_SERVER_ERROR_MESSAGE = 'OIDC token exchange error - internal server error';

/**
 * Base64 text is padded with `=` to a multiple of this many characters.
 */
const BASE64_GROUP_LENGTH = 4;

/**
 * Milliseconds in one second, for turning a Unix timestamp into a `Date`.
 */
const MILLISECONDS_PER_SECOND = 1000;

/**
 * Raised when an OIDC exchange is rejected.
 *
 * The message is one of npm's generic exchange messages so clients learn nothing about which trust
 * check failed; audit rows carry the detail.
 */
export class OidcExchangeError extends Schema.TaggedError<OidcExchangeError>()(
  'OidcExchangeError',
  {
    /**
     * HTTP status returned to the client.
     */
    status: Schema.Literals([400, 401, 404, 500]),

    /**
     * Npm-compatible exchange error message.
     */
    message: Schema.String,
  },
) {}

/**
 * Inputs shared by the publish and install exchanges.
 */
export type OidcExchangeInput = {
  /**
   * Raw OIDC id_token from the `Authorization: Bearer` header.
   */
  bearerToken: string;

  /**
   * Clock override for tests, in Unix seconds.
   */
  nowSeconds?: number;

  /**
   * Discovery and JWKS fetch override for tests.
   */
  fetchJwks?: JwksFetch;
};

/**
 * Unverified JWT claims decoded only for safe failure audit context.
 *
 * These values must never be used for authorization decisions.
 */
export type UnverifiedOidcClaims = {
  /**
   * Unverified issuer claim when the compact JWT payload can be decoded.
   */
  issuer: string | null;

  /**
   * Unverified subject claim used only to derive an audit hash.
   */
  subject: string | null;

  /**
   * Provider inferred from the unverified issuer for audit categorization.
   */
  provider: WorkloadProviderId | null;

  /**
   * Whether the unverified payload carried a non-empty `jti`.
   */
  hasJti: boolean;

  /**
   * Whether the unverified audience is (or contains) Vercel's default `https://vercel.com/<team
   * slug>` audience.
   */
  hasVercelDefaultAudience: boolean;
};

/**
 * Failure reasons for tokens rejected before their signature was verified. They are only logged,
 * never audited: anyone can send unauthenticated tokens.
 */
export type UnverifiedFailureReason =
  | 'invalid_token'
  | 'unknown_issuer'
  | 'missing_jti'
  | 'audience_mismatch'
  | 'vercel_default_audience';

/**
 * Verified token fields used to derive a replay nonce.
 */
export type ReplayIdentifierInput = {
  /**
   * Verified `jti`, or null when the provider sent none.
   */
  jwtId: string | null;
};

/**
 * Verified token fields used to derive the replay nonce of earlier releases.
 */
export type PriorReplayIdentifierInput = Pick<
  VerifiedOidcJwt,
  'issuer' | 'subject' | 'jwtId' | 'issuedAt' | 'expiresAt'
>;

/**
 * The generic internal exchange failure.
 */
export const internalError: Effect.Effect<never, OidcExchangeError> = Effect.fail(
  new OidcExchangeError({ status: 500, message: INTERNAL_SERVER_ERROR_MESSAGE }),
);

/**
 * The generic unauthorized exchange failure.
 */
export const unauthorized: Effect.Effect<never, OidcExchangeError> = Effect.fail(
  new OidcExchangeError({ status: 401, message: UNAUTHORIZED_MESSAGE }),
);

/**
 * Verification options constructed from exchange input.
 */
export type OidcVerifyOptions = {
  /**
   * Expected OIDC audience for the exchange.
   */
  expectedAudience: string;

  /**
   * Clock override for tests, in Unix seconds.
   */
  nowSeconds?: number;

  /**
   * Discovery and JWKS fetch override for tests.
   */
  fetchJwks?: JwksFetch;
};

/**
 * Builds the JWT verification options from exchange input.
 */
export function verifyOptionsFor(
  input: OidcExchangeInput,
  expectedAudience: string,
): OidcVerifyOptions {
  const options: OidcVerifyOptions = {
    expectedAudience,
  };
  if (input.nowSeconds !== undefined) {
    options.nowSeconds = input.nowSeconds;
  }

  if (input.fetchJwks !== undefined) {
    options.fetchJwks = input.fetchJwks;
  }

  return options;
}

/**
 * Maps verifier diagnostics to the stable failure reasons used in logs.
 *
 * Client-facing exchange errors remain intentionally generic, but operators need enough reason
 * detail to distinguish issuer, audience, and missing `jti` failures. A token whose audience is
 * Vercel's default audience gets its own reason because it means the project never requested a
 * Tarlane audience.
 */
export function auditFailureReasonForVerificationFailure(
  reason: string,
  unverified?: Pick<UnverifiedOidcClaims, 'hasVercelDefaultAudience'>,
): UnverifiedFailureReason {
  if (reason === 'unsupported issuer') {
    return 'unknown_issuer';
  }

  if (reason === 'missing jwt id') {
    return 'missing_jti';
  }

  if (reason === 'invalid audience') {
    return unverified?.hasVercelDefaultAudience === true
      ? 'vercel_default_audience'
      : 'audience_mismatch';
  }

  return 'invalid_token';
}

/**
 * Logs a token rejected before its signature was verified.
 *
 * Unauthenticated callers can send unlimited garbage tokens, so these failures are never written to
 * the audit log. The log line carries the stable reason and the verifier diagnostic (a fixed
 * vocabulary), but no token content, issuer, or subject.
 */
export function logUnverifiedExchangeFailure(
  exchange: 'publish' | 'install',
  failureReason: string,
  claims: UnverifiedOidcClaims,
): Effect.Effect<void> {
  return Effect.logWarning('oidc token rejected before signature verification').pipe(
    Effect.annotateLogs({
      event: 'npm.oidc.exchange.unverified_rejected',
      exchange,
      reason: auditFailureReasonForVerificationFailure(failureReason, claims),
      verification: failureReason,
      provider: claims.provider,
      hasJti: claims.hasJti,
    }),
  );
}

/**
 * Best-effort cleanup for partially inserted OIDC session tokens.
 *
 * Session rows are written in one D1 batch, which is atomic, but cleanup keeps a failed exchange
 * from leaving a usable token behind should that change.
 */
export function cleanupInsertedToken(tokenId: string): Effect.Effect<void, never, Database> {
  return Database.use((database) =>
    database.query(
      'tokens.deleteFailedSession',
      (db) =>
        db`DELETE FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${tokenId}`,
    ),
  ).pipe(Effect.ignore);
}

/**
 * Decodes best-effort audit context from an unverified compact JWT payload.
 *
 * The caller uses this only after verification fails, so the returned values are limited to
 * non-authoritative audit categorization and subject hashing.
 */
export function readUnverifiedOidcClaims(token: string): UnverifiedOidcClaims {
  const parts = splitCompactOidcJwt(token);
  const claims = parts === null ? null : decodeBase64UrlJson(parts[1]);
  const issuer = isJsonRecord(claims) && typeof claims.iss === 'string' ? claims.iss : null;
  const subject = isJsonRecord(claims) && typeof claims.sub === 'string' ? claims.sub : null;
  const jti = isJsonRecord(claims) ? claims.jti : undefined;
  return {
    issuer,
    subject,
    provider: issuer === null ? null : (detectWorkloadProviderByIssuer(issuer)?.id ?? null),
    hasJti: typeof jti === 'string' && jti.length > 0,
    hasVercelDefaultAudience: hasVercelDefaultAudience(
      audiences(isJsonRecord(claims) ? claims.aud : undefined),
    ),
  };
}

/**
 * Reads the string values of an unverified `aud` claim.
 */
function audiences(value: unknown): Array<string> {
  if (typeof value === 'string') {
    return [value];
  }

  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/**
 * Decodes JSON text into a typed JSON value.
 */
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

/**
 * Decodes a base64url JSON segment without throwing.
 *
 * Malformed data returns `null` so invalid tokens can still produce a generic npm-compatible
 * unauthorized response.
 */
function decodeBase64UrlJson(value: string): Schema.Json | null {
  try {
    const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
    const padding =
      (BASE64_GROUP_LENGTH - (base64.length % BASE64_GROUP_LENGTH)) % BASE64_GROUP_LENGTH;
    const padded = base64.padEnd(base64.length + padding, '=');
    const decoded = decodeJson(atob(padded));
    return Option.isSome(decoded) ? decoded.value : null;
  } catch {
    return null;
  }
}

/**
 * Converts a Unix timestamp to the ISO string shape returned by exchanges.
 */
export function unixSecondsToIso(seconds: number): string {
  return new Date(seconds * MILLISECONDS_PER_SECOND).toISOString();
}

/**
 * Returns the identifier consumed as the replay nonce for a verified token.
 *
 * Uses the token's `jti` when present. Otherwise hashes the signed JWS input (`header.payload`,
 * excluding the mutable signature segment so ECDSA signature malleability cannot mint a second
 * nonce), so one provider token cannot be exchanged twice while two jobs whose tokens share a
 * subject and timestamps stay apart. This does not make a provider's tokens single-use: a provider
 * that lets its holders mint new tokens (Vercel) yields a fresh identifier each time.
 *
 * The namespace (`package:<name>` or `install`) is part of every identifier: CI jobs such as `pnpm
 * -r publish` reuse one provider token for each package they publish, and the same token may also
 * authenticate the install step, so a token may be exchanged once per namespace but never twice for
 * the same one.
 */
export const replayIdentifier = Effect.fnUntraced(function* (
  verified: ReplayIdentifierInput,
  bearerToken: string,
  namespace: string,
) {
  if (verified.jwtId !== null) {
    return `${verified.jwtId}\0${namespace}`;
  }

  const lastDot = bearerToken.lastIndexOf('.');
  const signingInput = lastDot > 0 ? bearerToken.slice(0, lastDot) : bearerToken;
  const hashing = yield* Hashing;
  const digest = yield* hashing.digestHex('SHA-256', `token\0${signingInput}`);
  return `derived:${digest}\0${namespace}`;
});

/**
 * Returns the identifier earlier releases recorded for a verified token, or null when it equals
 * {@link replayIdentifier}.
 *
 * Tokens with an `iat` but no `jti` used to be identified by `iss`, `sub`, `iat`, and `exp`. Rows
 * stored that way stay valid until they expire, so a token exchanged before an upgrade cannot be
 * exchanged again after it. New rows never use this format.
 *
 * Such a row cannot tell two jobs apart when their tokens share all four claims: both are rejected
 * for that namespace until the row expires shortly after the token does. A job that requests a new
 * token with a later `iat` is not affected.
 */
export const priorReplayIdentifier = Effect.fnUntraced(function* (
  verified: PriorReplayIdentifierInput,
  namespace: string,
) {
  if (verified.jwtId !== null || verified.issuedAt === null) {
    return null;
  }

  const hashing = yield* Hashing;
  const digest = yield* hashing.digestHex(
    'SHA-256',
    `claims\0${verified.issuer}\0${verified.subject}\0${verified.issuedAt}\0${verified.expiresAt}`,
  );
  return `derived:${digest}\0${namespace}`;
});

/**
 * Returns the identifier to consume for a verified token and the one earlier releases may have
 * recorded for it, named as `consumeOidcReplayNonce` expects them.
 */
export const replayIdentifiers = Effect.fnUntraced(function* (
  verified: PriorReplayIdentifierInput,
  bearerToken: string,
  namespace: string,
) {
  return {
    jwtId: yield* replayIdentifier(verified, bearerToken, namespace),
    priorJwtId: yield* priorReplayIdentifier(verified, namespace),
  };
});

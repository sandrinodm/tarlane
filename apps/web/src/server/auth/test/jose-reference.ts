import type { JSONWebKeySet, JWTPayload, JWTVerifyGetKey } from 'jose';

import { Predicate } from 'effect';
import { createLocalJWKSet, decodeProtectedHeader, errors, jwtVerify } from 'jose';

import type { RawJwk } from '../jwks.server.ts';

/**
 * The logout-token verifier written directly on `jose`, kept as an independent oracle for the
 * differential spec.
 *
 * It is a straight copy of the verification logic, with Effect removed and the outcome reduced to a
 * plain value. Do not "improve" it: its job is to keep the reference behaviour. `jose` is a
 * devDependency of `apps/web` for this file and the specs only; no production module imports it.
 */

/**
 * Event member that identifies a back-channel logout token.
 */
const BACKCHANNEL_LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout';

/**
 * Token type Okta sets on Global Token Revocation tokens.
 */
const GLOBAL_TOKEN_REVOCATION_TYPE = 'global-token-revocation+jwt';

/**
 * Allowed clock difference in seconds.
 */
const CLOCK_TOLERANCE_SECONDS = 60;

/**
 * Longest token accepted, in characters.
 */
const MAX_LOGOUT_TOKEN_LENGTH = 8192;

/**
 * Longest single segment accepted, in characters.
 */
const MAX_LOGOUT_TOKEN_SEGMENT_LENGTH = 4096;

/**
 * What a reference verification ended with.
 */
export type ReferenceOutcome =
  | {
      readonly ok: true;
      readonly claims: {
        readonly jti: string;
        readonly iat: number;
        readonly exp: number;
        readonly sub: string | null;
        readonly sid: string | null;
      };
    }
  | { readonly ok: false; readonly error: string };

/**
 * A rejection with a reason.
 */
const reject = (reason: string): ReferenceOutcome => ({ ok: false, error: reason });

/**
 * Checks whether a caught `jose` error indicates an unavailable or invalid remote key set.
 */
function isJoseJwksError(error: unknown): boolean {
  if (!Predicate.isObject(error) || !('code' in error)) {
    return false;
  }

  return error.code === errors.JWKSTimeout.code || error.code === errors.JWKSInvalid.code;
}

/**
 * Narrows a local key-set container for `jose`'s `createLocalJWKSet` while allowing specs to supply
 * intentionally malformed JWK objects.
 */
function isLocalJwkSet(value: { readonly keys: ReadonlyArray<RawJwk> }): value is JSONWebKeySet {
  return Array.isArray(value.keys);
}

/**
 * Checks the shape and protected header of a token; returns a rejection reason or null.
 */
function checkHeader(token: string, kind: 'auth0' | 'okta'): string | null {
  if (
    token.length > MAX_LOGOUT_TOKEN_LENGTH ||
    token.split('.').some((part) => part.length > MAX_LOGOUT_TOKEN_SEGMENT_LENGTH)
  ) {
    return 'verification_failed';
  }

  let header: ReturnType<typeof decodeProtectedHeader>;
  try {
    header = decodeProtectedHeader(token);
  } catch {
    return 'verification_failed';
  }

  if (header.alg !== 'RS256') {
    return 'invalid_alg';
  }

  const type = typeof header.typ === 'string' ? header.typ.toLowerCase() : null;
  const accepted =
    kind === 'okta'
      ? type === GLOBAL_TOKEN_REVOCATION_TYPE
      : header.typ === undefined || type === 'jwt' || type === 'logout+jwt';
  return accepted ? null : 'invalid_typ';
}

/**
 * Verifies the signature and registered claims with `jose`; returns the payload or a rejection.
 */
async function verifyJwt(
  token: string,
  getKey: JWTVerifyGetKey,
  options: Parameters<typeof jwtVerify>[2],
): Promise<{ payload: JWTPayload } | ReferenceOutcome> {
  try {
    const { payload } = await jwtVerify(token, getKey, {
      ...options,
      algorithms: ['RS256'],
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
    });
    return { payload };
  } catch (error) {
    if (isJoseJwksError(error) || Predicate.isTagged(error, 'JwksUnavailableError')) {
      return reject('JwksUnavailableError');
    }

    return reject('verification_failed');
  }
}

/**
 * Reads the claims every accepted token must carry.
 */
function readClaims(payload: JWTPayload): ReferenceOutcome {
  const { jti, iat, exp, sub, sid } = payload;
  if (typeof jti !== 'string' || jti === '' || typeof iat !== 'number' || typeof exp !== 'number') {
    return reject('invalid_claims');
  }

  if (
    (sub !== undefined && (typeof sub !== 'string' || sub === '')) ||
    (sid !== undefined && (typeof sid !== 'string' || sid === ''))
  ) {
    return reject('invalid_claims');
  }

  return {
    ok: true,
    claims: {
      jti,
      iat,
      exp,
      sub: sub ?? null,
      sid: sid ?? null,
    },
  };
}

/**
 * Builds a resolver over a local key set.
 */
export function referenceKeys(keys: ReadonlyArray<RawJwk>): JWTVerifyGetKey {
  const keySet = { keys };
  if (!isLocalJwkSet(keySet)) {
    throw new TypeError('invalid_key_set');
  }

  return createLocalJWKSet(keySet);
}

/**
 * The reference Auth0 back-channel logout token verification.
 */
export async function referenceVerifyAuth0(input: {
  token: string;
  issuer: string;
  clientId: string;
  getKey: JWTVerifyGetKey;
  now: Date;
}): Promise<ReferenceOutcome> {
  const headerProblem = checkHeader(input.token, 'auth0');
  if (headerProblem !== null) {
    return reject(headerProblem);
  }

  const verified = await verifyJwt(input.token, input.getKey, {
    issuer: input.issuer,
    audience: input.clientId,
    maxTokenAge: '5m',
    requiredClaims: ['iss', 'aud', 'iat', 'exp', 'jti'],
    currentDate: input.now,
  });
  if ('ok' in verified) {
    return verified;
  }

  const { payload } = verified;
  const events = payload.events;
  if (
    !Predicate.isObject(events) ||
    Array.isArray(events) ||
    !(BACKCHANNEL_LOGOUT_EVENT in events)
  ) {
    return reject('missing_logout_event');
  }

  const logoutEvent = events[BACKCHANNEL_LOGOUT_EVENT];
  if (typeof logoutEvent !== 'object' || logoutEvent === null) {
    return reject('missing_logout_event');
  }

  if ('nonce' in payload) {
    return reject('nonce_present');
  }

  const claims = readClaims(payload);
  if (claims.ok && claims.claims.sub === null && claims.claims.sid === null) {
    return reject('missing_sub_and_sid');
  }

  return claims;
}

/**
 * The reference Okta Global Token Revocation token verification.
 */
export async function referenceVerifyOkta(input: {
  token: string;
  issuer: string;
  endpointUrl: string;
  clientId: string;
  getKey: JWTVerifyGetKey;
  now: Date;
}): Promise<ReferenceOutcome> {
  const headerProblem = checkHeader(input.token, 'okta');
  if (headerProblem !== null) {
    return reject(headerProblem);
  }

  const verified = await verifyJwt(input.token, input.getKey, {
    issuer: input.issuer,
    audience: input.endpointUrl,
    maxTokenAge: '10m',
    requiredClaims: ['iss', 'aud', 'iat', 'exp', 'jti', 'sub'],
    currentDate: input.now,
  });
  if ('ok' in verified) {
    return verified;
  }

  if (verified.payload.sub !== input.clientId) {
    return reject('invalid_subject');
  }

  return readClaims(verified.payload);
}

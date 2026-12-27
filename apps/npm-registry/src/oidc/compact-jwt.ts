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
 * Splits a compact JWT only when all three segments fit the verifier's limits. Both verification
 * and failure diagnostics apply these bounds before decoding.
 */
export function splitCompactOidcJwt(token: string): [string, string, string] | null {
  if (token.length > MAX_OIDC_JWT_LENGTH) {
    return null;
  }

  const parts = token.split('.');
  const [header, payload, signature] = parts;
  if (parts.length !== COMPACT_JWT_SEGMENT_COUNT || !header || !payload || !signature) {
    return null;
  }

  return parts.some((part) => part.length > MAX_OIDC_JWT_SEGMENT_LENGTH)
    ? null
    : [header, payload, signature];
}

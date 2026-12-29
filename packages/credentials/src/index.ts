/**
 * Number of leading secret characters stored as the searchable lookup prefix.
 */
const TOKEN_PREFIX_LENGTH = 12;

/**
 * Number of leading secret characters shown in a redacted display value.
 */
const MASKED_PREFIX_LENGTH = 6;

/**
 * Number of trailing secret characters shown in a redacted display value.
 */
const MASKED_SUFFIX_LENGTH = 4;

/**
 * Matches a `Bearer` Authorization header and captures the token after the scheme. The capture
 * starts at a non-space, so a long run of spaces cannot make the match backtrack.
 */
const BEARER_HEADER_PATTERN = /^Bearer\s+(\S.*)$/i;

/**
 * Matches a `Basic` Authorization header and captures the encoded credentials after the scheme.
 */
const BASIC_HEADER_PATTERN = /^Basic\s+(\S.*)$/i;

/**
 * Random bytes in a generated token secret, before base64url encoding. Shared with
 * `@tarlane/credentials/effect`; not part of the public API.
 */
export const TOKEN_RANDOM_BYTES = 30;

/**
 * Prefix identifying what a token secret grants: npm registry tokens, Docker credentials, or
 * short-lived Docker bearer sessions.
 */
export type TokenSecretPrefix = 'npm' | 'dck' | 'dbr';

/**
 * Generates an opaque token secret such as `npm_<40 base64url chars>`.
 */
export function generateTokenSecret(prefix: TokenSecretPrefix): string {
  const bytes = crypto.getRandomValues(new Uint8Array(TOKEN_RANDOM_BYTES));
  return `${prefix}_${base64UrlEncode(bytes)}`;
}

/**
 * Returns the non-secret lookup prefix stored next to a token hash.
 */
export function tokenPrefixForSecret(secret: string): string {
  return secret.slice(0, TOKEN_PREFIX_LENGTH);
}

/**
 * Builds the redacted display value shown for a stored token. A secret too short to hide anything
 * between the visible ends is masked completely.
 */
export function maskTokenSecret(secret: string): string {
  if (secret.length <= MASKED_PREFIX_LENGTH + MASKED_SUFFIX_LENGTH) {
    return '...';
  }

  return `${secret.slice(0, MASKED_PREFIX_LENGTH)}...${secret.slice(-MASKED_SUFFIX_LENGTH)}`;
}

/**
 * Hashes a token secret for durable lookup as lowercase hex SHA-256.
 */
export async function hashTokenSecret(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Extracts the secret from a `Bearer` Authorization header, case-insensitively.
 */
export function extractBearerToken(authorization: string | null): string | null {
  if (authorization === null) {
    return null;
  }

  const match = BEARER_HEADER_PATTERN.exec(authorization.trim());
  return match?.[1]?.trim() || null;
}

/**
 * Extracts `username:password` credentials from a `Basic` Authorization header, case-insensitively.
 * The username may be empty, as in `curl -u :<token>`. Returns null when the header is missing,
 * malformed, or has an empty password.
 */
export function extractBasicCredentials(
  authorization: string | null,
): { username: string; password: string } | null {
  if (authorization === null) {
    return null;
  }

  const match = BASIC_HEADER_PATTERN.exec(authorization.trim());
  if (match === null) {
    return null;
  }

  try {
    const bytes = Uint8Array.from(atob(match[1] ?? ''), (char) => char.charCodeAt(0));
    // Not fatal: a client that sends another charset in the username still has a usable password.
    const decoded = new TextDecoder().decode(bytes);
    const separator = decoded.indexOf(':');
    if (separator === -1) {
      return null;
    }

    const username = decoded.slice(0, separator);
    const password = decoded.slice(separator + 1);
    return password.length > 0 ? { username, password } : null;
  } catch {
    return null;
  }
}

/**
 * Encodes bytes as URL-safe base64 without padding. Shared with `@tarlane/credentials/effect`; not
 * part of the public API.
 */
export function base64UrlEncode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

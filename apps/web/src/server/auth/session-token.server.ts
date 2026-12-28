import { Hashing, Ids } from '@tarlane/crypto';
import { Effect } from 'effect';

/**
 * Number of random bytes used for each opaque session ID.
 */
export const SESSION_TOKEN_BYTES = 32;

/**
 * Creates a URL-safe opaque session ID from random bytes drawn from `Ids`.
 */
export const newSessionId = Effect.map(
  Ids.use((ids) => ids.randomBytes(SESSION_TOKEN_BYTES)),
  (bytes) => encodeSessionToken(bytes),
);

/**
 * Hashes a session ID for storage and lookup: lowercase hex SHA-256.
 */
export const hashSessionId = (sessionId: string) =>
  Hashing.use((hashing) => hashing.digestHex('SHA-256', sessionId));

/**
 * Encodes random bytes as the URL-safe opaque session ID.
 */
export function encodeSessionToken(bytes: Uint8Array): string {
  return base64UrlEncode(bytes);
}

/**
 * Encodes bytes as unpadded base64url.
 */
function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

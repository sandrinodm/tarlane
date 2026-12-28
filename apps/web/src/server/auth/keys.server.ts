/**
 * Length in bits of every derived HMAC and AES-GCM key.
 */
const DERIVED_KEY_LENGTH_BITS = 256;

/**
 * Shortest `SESSION_SECRET` accepted for signing and encrypting cookies.
 */
export const MIN_SESSION_SECRET_LENGTH = 32;

/**
 * Message raised when `SESSION_SECRET` is shorter than the minimum.
 */
export const SESSION_SECRET_TOO_SHORT = `SESSION_SECRET must be at least ${MIN_SESSION_SECRET_LENGTH} characters`;

/**
 * Purposes a key may be derived for from `SESSION_SECRET`. Each purpose gets an independent key, so
 * one secret never directly keys two algorithms.
 */
export type DerivedKeyPurpose = 'session-cookie' | 'oauth-state';

/**
 * Derives a purpose-bound HMAC-SHA256 or AES-GCM key from the session secret with HKDF-SHA256.
 * Rejects a secret below the minimum length.
 */
export async function deriveSecretKey(
  secret: string,
  purpose: DerivedKeyPurpose,
  algorithm: 'HMAC' | 'AES-GCM',
): Promise<CryptoKey> {
  if (secret.length < MIN_SESSION_SECRET_LENGTH) {
    throw new Error(SESSION_SECRET_TOO_SHORT);
  }

  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    'HKDF',
    false,
    ['deriveKey'],
  );
  const params = {
    name: 'HKDF',
    hash: 'SHA-256',
    salt: new TextEncoder().encode('tarlane-dashboard'),
    info: new TextEncoder().encode(`tarlane:${purpose}:v1`),
  };
  return algorithm === 'HMAC'
    ? crypto.subtle.deriveKey(
        params,
        material,
        { name: 'HMAC', hash: 'SHA-256', length: DERIVED_KEY_LENGTH_BITS },
        false,
        ['sign', 'verify'],
      )
    : crypto.subtle.deriveKey(
        params,
        material,
        { name: 'AES-GCM', length: DERIVED_KEY_LENGTH_BITS },
        false,
        ['encrypt', 'decrypt'],
      );
}

import { Hashing } from '@tarlane/crypto';
import { Effect } from 'effect';

/**
 * Namespace used when deriving persistent OIDC subject hashes.
 *
 * Keeping a fixed namespace prevents accidental collisions with other SHA-256 values stored by the
 * registry while still producing deterministic lookup keys for the same provider subject.
 */
const OIDC_SUBJECT_HASH_NAMESPACE = 'tarlane-oidc-subject';

/**
 * Hashes a provider OIDC subject for durable registry storage.
 *
 * Raw OIDC `sub` claims can contain repository names, project paths, or user identifiers.
 * Persisting this namespaced SHA-256 value lets the registry correlate exchange/session/replay
 * records without storing the raw claim.
 */
export const hashOidcSubject = Effect.fnUntraced(function* (subject: string) {
  const hashing = yield* Hashing;
  const bytes = yield* hashing.digest('SHA-256', `${OIDC_SUBJECT_HASH_NAMESPACE}\0${subject}`);
  return `sha256:${base64UrlEncode(bytes)}`;
});

/**
 * Encodes subject hash bytes as URL-safe base64 without padding.
 */
function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

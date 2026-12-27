import { Hashing, Ids } from '@tarlane/crypto';
import { Effect } from 'effect';

import type { TokenSecretPrefix } from './index.ts';

import { base64UrlEncode, TOKEN_RANDOM_BYTES } from './index.ts';

/**
 * Hashes a token secret for durable lookup as lowercase hex SHA-256.
 *
 * Runs on every authenticated request, so it is untraced.
 */
export const hashTokenSecret = Effect.fnUntraced(function* (secret: string) {
  const hashing = yield* Hashing;
  return yield* hashing.digestHex('SHA-256', secret);
});

/**
 * Generates an opaque token secret such as `npm_<40 base64url chars>` from 30 random bytes supplied
 * by the `Ids` service.
 */
export const generateTokenSecret = Effect.fnUntraced(function* (prefix: TokenSecretPrefix) {
  const ids = yield* Ids;
  const bytes = yield* ids.randomBytes(TOKEN_RANDOM_BYTES);
  return `${prefix}_${base64UrlEncode(bytes)}`;
});

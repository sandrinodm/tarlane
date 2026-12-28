import { Hashing } from '@tarlane/crypto';
import { GENERATED_ID_LENGTH } from '@tarlane/db';
import { Effect, Schema } from 'effect';

import { prefixedId } from './ids.server.ts';
import { WebError } from './runtime/errors.server.ts';

/**
 * A fresh nonce per rendered form. Internal callers without a form get a random row ID.
 */
export const IssuanceId = Schema.optional(
  Schema.String.check(Schema.isPattern(/^issue_[a-zA-Z0-9]{21}$/u)),
);

/**
 * Bind a submitted form to its actor and credential kind. Concurrent retries compete for one
 * primary key. The credential secret is always independently random.
 */
export const credentialId = Effect.fn('issuance.credentialId')(function* (
  kind: 'tok' | 'dck',
  actor: string,
  nonce: string | undefined,
) {
  if (nonce === undefined) {
    return yield* prefixedId(kind);
  }

  const digest = yield* (yield* Hashing).digestHex('SHA-256', kind + ':' + actor + ':' + nonce);
  return kind + '_' + digest.slice(0, GENERATED_ID_LENGTH);
});

/**
 * Never return a second secret for an already processed form.
 */
export const duplicateIssuance = () =>
  new WebError({
    reason: 'conflict',
    message:
      'This form already issued a credential. Check your tokens and revoke it if you lost the secret.',
  });

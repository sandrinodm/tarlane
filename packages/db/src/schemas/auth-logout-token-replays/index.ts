import { Schema } from 'effect';

import { table } from '../shared.ts';

/**
 * Consumed identity-provider logout request identifiers used for replay protection. Raw `jti`
 * claims are never stored.
 */
export const authLogoutTokenReplays = table(
  'auth_logout_token_replays',
  {
    /**
     * Identity provider that issued the logout token.
     */
    provider: Schema.Literals(['okta', 'auth0']),

    /**
     * Issuer that signed the logout token.
     */
    issuer: Schema.String,

    /**
     * Hash of the raw JWT `jti`.
     */
    jtiHash: Schema.String,

    /**
     * Unix timestamp at which the token expires. Rows past this time can be removed.
     */
    expiresAt: Schema.Int,

    /**
     * Unix timestamp when the token was consumed.
     */
    createdAt: Schema.Int,

    /**
     * `pending` while the request consumed the identifier but its effect has not committed yet (a
     * retry repeats it); `completed` once it has, or once the request was answered without an
     * effect to repeat.
     */
    status: Schema.Literals(['pending', 'completed']),

    /**
     * Dashboard user a pending request resolved, kept so a retry repeats the same revocation.
     */
    targetUserId: Schema.NullOr(Schema.String),

    /**
     * How the pending request named its user.
     */
    targetSubjectFormat: Schema.NullOr(Schema.Literals(['email', 'iss_sub'])),
  },
  ['createdAt', 'status'],
);

import { Schema } from 'effect';

import { table } from '../shared.ts';

/**
 * OAuth/OIDC identities linked to dashboard users.
 */
export const userIdentities = table(
  'user_identities',
  {
    /**
     * Stable linked identity identifier.
     */
    id: Schema.String,

    /**
     * Dashboard user that owns this provider identity.
     */
    userId: Schema.String,

    /**
     * OAuth/OIDC provider that issued this identity.
     */
    provider: Schema.Literals(['google', 'github', 'okta', 'auth0']),

    /**
     * Stable provider subject claim or user id.
     */
    providerSubject: Schema.String,

    /**
     * Email address asserted by the provider for this identity.
     */
    email: Schema.String,

    /**
     * Whether the provider asserted the email address as verified.
     */
    emailVerified: Schema.Int,

    /**
     * JSON object containing sanitized provider claims retained for audit context.
     */
    providerClaims: Schema.String,

    /**
     * Unix timestamp for when the identity was first linked.
     */
    createdAt: Schema.Int,

    /**
     * Unix timestamp for the most recent identity refresh.
     */
    updatedAt: Schema.Int,
  },
  ['emailVerified', 'providerClaims', 'createdAt', 'updatedAt'],
);

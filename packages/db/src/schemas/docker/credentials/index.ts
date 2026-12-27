import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Docker registry login credentials.
 *
 * These are long-lived source credentials used to mint short-lived Docker bearer tokens. Raw
 * secrets are never stored.
 */
export const dockerCredentials = table(
  'docker_credentials',
  {
    /**
     * Stable credential identifier for scopes, sessions, and audit references.
     */
    id: Schema.String,

    /**
     * Human-readable credential label.
     */
    name: Schema.String,

    /**
     * Optional management description.
     */
    description: Schema.NullOr(Schema.String),

    /**
     * Non-secret token prefix used to find candidate credentials.
     */
    tokenPrefix: Schema.String,

    /**
     * Cryptographic hash of the full credential secret.
     */
    tokenHash: Schema.String,

    /**
     * Redacted display value safe for dashboard and audit use.
     */
    tokenMask: Schema.String,

    /**
     * Dashboard user that owns this persistent credential.
     */
    ownerUserId: Schema.NullOr(Schema.String),

    /**
     * Credential class.
     */
    kind: Schema.Literals(['admin', 'automation', 'temporary']),

    /**
     * JSON array of CIDR ranges allowed to use the credential.
     */
    cidrWhitelistJson: Schema.String,

    /**
     * Unix timestamp after which this credential is invalid.
     */
    expiresAt: Schema.NullOr(Schema.Int),

    /**
     * Unix timestamp for explicit revocation.
     */
    revokedAt: Schema.NullOr(Schema.Int),

    /**
     * Unix timestamp for the most recent successful use.
     */
    lastUsedAt: Schema.NullOr(Schema.Int),

    /**
     * Unix timestamp for credential creation.
     */
    createdAt: Schema.Int,

    /**
     * Unix timestamp for the most recent credential metadata change.
     */
    updatedAt: Schema.Int,
  },
  ['kind', 'cidrWhitelistJson', 'createdAt', 'updatedAt'],
);

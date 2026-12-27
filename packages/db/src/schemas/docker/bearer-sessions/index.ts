import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Short-lived Docker bearer tokens minted from source credentials.
 */
export const dockerBearerSessions = table(
  'docker_bearer_sessions',
  {
    /**
     * Stable bearer session identifier.
     */
    id: Schema.String,

    /**
     * Source credential used to mint the bearer token.
     */
    credentialId: Schema.String,

    /**
     * Non-secret bearer prefix used for candidate lookup.
     */
    tokenPrefix: Schema.String,

    /**
     * Cryptographic hash of the full bearer token.
     */
    tokenHash: Schema.String,

    /**
     * Redacted bearer value safe for logs.
     */
    tokenMask: Schema.String,

    /**
     * JSON access array returned by the Docker token endpoint.
     */
    accessJson: Schema.String,

    /**
     * Unix timestamp after which the bearer token is invalid.
     */
    expiresAt: Schema.Int,

    /**
     * Unix timestamp for explicit bearer revocation.
     */
    revokedAt: Schema.NullOr(Schema.Int),

    /**
     * Unix timestamp for the most recent successful use.
     */
    lastUsedAt: Schema.NullOr(Schema.Int),

    /**
     * Unix timestamp for bearer creation.
     */
    createdAt: Schema.Int,
  },
  ['accessJson', 'createdAt'],
);

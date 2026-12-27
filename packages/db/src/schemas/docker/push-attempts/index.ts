import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Docker push transaction ledger.
 */
export const dockerPushAttempts = table(
  'docker_push_attempts',
  {
    /**
     * Stable push attempt identifier.
     */
    id: Schema.String,

    /**
     * Repository being pushed.
     */
    repositoryName: Schema.String,

    /**
     * Client-supplied tag or digest reference for the push.
     */
    reference: Schema.NullOr(Schema.String),

    /**
     * Credential that initiated the push.
     */
    credentialId: Schema.NullOr(Schema.String),

    /**
     * Upload associated with the latest blob write, when applicable.
     */
    uploadId: Schema.NullOr(Schema.String),

    /**
     * Current push status.
     */
    status: Schema.Literals(['started', 'blob_uploaded', 'manifest_active', 'cancelled', 'failed']),

    /**
     * Manifest digest activated by this push.
     */
    manifestDigest: Schema.NullOr(Schema.String),

    /**
     * Machine-readable failure code.
     */
    errorCode: Schema.NullOr(Schema.String),

    /**
     * Human-readable failure message.
     */
    errorMessage: Schema.NullOr(Schema.String),

    /**
     * Unix timestamp when the push began.
     */
    startedAt: Schema.Int,

    /**
     * Unix timestamp when the push reached a terminal state.
     */
    finishedAt: Schema.NullOr(Schema.Int),
  },
  ['status', 'startedAt'],
);

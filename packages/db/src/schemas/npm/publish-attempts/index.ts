import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Publish transaction ledger.
 *
 * Publish attempts track the multi-step write path across D1 metadata and R2 object storage so
 * failed or partially-completed publishes can be diagnosed.
 */
export const publishAttempts = table(
  'npm_publish_attempts',
  {
    /**
     * Stable publish attempt identifier.
     *
     * Version rows can reference this id to connect package state with the transaction that created
     * it.
     */
    id: Schema.String,

    /**
     * Package being published.
     *
     * The value is stored directly because an attempt may fail before all package/version
     * relationships are available.
     */
    packageName: Schema.String,

    /**
     * Version being published.
     *
     * This records publisher intent even if validation or artifact upload fails.
     */
    version: Schema.String,

    /**
     * Token that initiated the publish attempt.
     *
     * It is nullable so deleting a token does not remove historical transaction records.
     */
    tokenId: Schema.NullOr(Schema.String),

    /**
     * Current attempt status.
     *
     * The state machine records whether the publish started, uploaded to R2, activated metadata, or
     * failed.
     */
    status: Schema.Literals(['started', 'r2_uploaded', 'active', 'failed']),

    /**
     * R2 key written during the publish attempt.
     *
     * This lets cleanup or recovery jobs find an uploaded tarball even when metadata activation
     * fails.
     */
    r2Key: Schema.NullOr(Schema.String),

    /**
     * Machine-readable failure code.
     *
     * Publish APIs use this to map internal failures to stable client or audit categories.
     */
    errorCode: Schema.NullOr(Schema.String),

    /**
     * Human-readable failure message.
     *
     * This is intended for diagnostics and audit trails, not for storing raw secrets or full
     * request bodies.
     */
    errorMessage: Schema.NullOr(Schema.String),

    /**
     * Unix timestamp when the publish attempt began.
     *
     * This is the anchor time for latency metrics and abandoned-attempt cleanup.
     */
    startedAt: Schema.Int,

    /**
     * Unix timestamp when the attempt reached a terminal state.
     *
     * Null means the attempt is still in progress or was abandoned before final status
     * reconciliation.
     */
    finishedAt: Schema.NullOr(Schema.Int),
  },
  ['status', 'startedAt'],
);

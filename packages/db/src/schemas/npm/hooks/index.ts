import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Npm hooks registered through npm's hooks API (`POST /-/npm/v1/hooks/hook`).
 *
 * A hook watches one package or every package in a scope and receives a signed webhook delivery
 * when that package's metadata changes.
 */
export const hooks = table(
  'npm_hooks',
  {
    /**
     * Stable hook identifier returned to npm.
     */
    id: Schema.String,

    /**
     * Hook target kind: one package or a whole scope.
     */
    type: Schema.Literals(['package', 'scope']),

    /**
     * Package name or scope (`@acme`) the hook watches.
     */
    name: Schema.String,

    /**
     * URL that receives deliveries.
     */
    endpoint: Schema.String,

    /**
     * Shared secret used to sign deliveries with `x-npm-signature`.
     */
    secret: Schema.String,

    /**
     * Dashboard user who owns the hook, through the token that created it.
     */
    ownerUserId: Schema.NullOr(Schema.String),

    /**
     * Token that created the hook.
     */
    createdByTokenId: Schema.NullOr(Schema.String),

    /**
     * Unix timestamp of the last delivery attempt.
     */
    lastDeliveryAt: Schema.NullOr(Schema.Int),

    /**
     * HTTP status of the last delivery attempt, or 0 when the request failed.
     */
    lastResponseCode: Schema.NullOr(Schema.Int),

    /**
     * Change sequence of the delivery that last wrote the two fields above, so a late retry of an
     * older change never overwrites a newer status.
     */
    lastDeliverySeq: Schema.NullOr(Schema.Int),

    /**
     * Highest change feed sequence already delivered to this hook, or definitively failed; dispatch
     * resumes after it. New hooks start at the newest change so they never replay history.
     */
    deliveredSeq: Schema.Int,

    createdAt: Schema.Int,

    updatedAt: Schema.Int,
  },
  ['deliveredSeq', 'createdAt', 'updatedAt'],
);

/**
 * Legacy singleton cursor into the change feed. Hook dispatch tracks a position per hook in
 * `npm_hooks.delivered_seq`; this table only seeds the positions of hooks created before that
 * column existed.
 */
export const hookCursor = table(
  'npm_hook_cursor',
  {
    /**
     * Always `default`.
     */
    id: Schema.String,

    /**
     * Highest change sequence already dispatched to hooks.
     */
    lastSeq: Schema.Int,

    updatedAt: Schema.Int,
  },
  ['id', 'lastSeq', 'updatedAt'],
);

/**
 * Pending hook delivery retries.
 *
 * A row exists only while a delivery may still be attempted. It is deleted on success, on a
 * terminal outcome, when its attempts or maximum age run out, and when the hook's endpoint or
 * secret changes. The exact signed body is stored in R2 under {@link hookDeliveries.payloadKey},
 * never in D1.
 */
export const hookDeliveries = table(
  'npm_hook_deliveries',
  {
    /**
     * Stable receiver de-duplication key (`<hook id>:<change sequence>`), also the `id` of the
     * signed envelope.
     */
    id: Schema.String,

    /**
     * Hook the delivery belongs to; removing the hook removes the row.
     */
    hookId: Schema.String,

    /**
     * Change feed sequence the delivery reports.
     */
    changeSeq: Schema.Int,

    /**
     * Package whose current authorization is checked before every retry.
     */
    packageName: Schema.String,

    /**
     * R2 key of the exact UTF-8 JSON body sent on every attempt.
     */
    payloadKey: Schema.String,

    /**
     * `x-npm-signature` header of the first attempt, sent unchanged on retries.
     */
    signature: Schema.String,

    /**
     * SHA-256 over the endpoint and secret the body was signed for. A retry is cancelled when the
     * hook's current endpoint and secret hash to a different value. The endpoint itself is not
     * stored, since its query may carry a receiver credential.
     */
    targetFingerprint: Schema.String,

    /**
     * Attempts claimed so far, including an interrupted attempt.
     */
    attempts: Schema.Int,

    /**
     * Unix seconds when the next attempt may start; while an attempt runs, the end of its lease.
     */
    nextAttemptAt: Schema.Int,

    /**
     * Status of the last attempt, or zero for transport failures.
     */
    lastResponseCode: Schema.NullOr(Schema.Int),

    /**
     * Unix seconds of the first attempt; retries stop after a maximum age.
     */
    createdAt: Schema.Int,
  },
  ['attempts'],
);

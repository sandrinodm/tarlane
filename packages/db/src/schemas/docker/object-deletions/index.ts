import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * R2 objects that may have to be deleted, filled by four writers: a manifest push and a blob commit
 * queue the key they are about to write (and remove it in the batch that records the row; a
 * commit's key is queued six hours ahead), triggers queue the key of every manifest or blob object
 * a row stops referencing, and an upload request that writes chunk objects queues one write marker
 * (with `upload_id`; removed in the batch that records the chunks). The scheduled cleanup takes
 * only entries older than a one-hour grace that no row references, and deletes such an object key
 * from R2. Upload markers wait the maximum writer lifetime (six hours) plus that grace and are
 * never taken while their session is active. Retiring the markers of a session leaves one
 * prefix-sweep row per session (`<session key>.sweep`), kept until the session's flagged sweep
 * finished or, when the session row cascaded away, until R2 lists the prefix empty; the row then
 * waits the writer lifetime plus one grace and the prefix is listed and emptied once more before it
 * goes. Object publication checks claimed_at atomically with its writes. A key a trigger queued
 * (`writer_done`) leaves the queue after its first successful delete; any other claimed key stays
 * as a tombstone and is deleted exactly once more, one grace after its first claim plus the writer
 * lifetime.
 */
export const dockerObjectDeletions = table(
  'docker_object_deletions',
  {
    /**
     * R2 object key to delete, or the queue key of an upload write marker (`<session
     * key>.writes/<id>`, never an R2 object).
     */
    objectKey: Schema.String,

    /**
     * Upload session of a write marker; null for object keys.
     */
    uploadId: Schema.NullOr(Schema.String),

    /**
     * Unix timestamp the grace period counts from: when the key was queued, or six hours after that
     * for the key of a blob commit. A tombstone moves it to its first claim plus the writer
     * lifetime; a prefix-sweep row is due when it is reached, and its first sweep moves it a writer
     * lifetime plus one grace ahead.
     */
    createdAt: Schema.Int,

    /**
     * Unix seconds of the first claim of an object (by the cleanup or by its failed writer);
     * publication requires null. On a prefix-sweep row, when its first sweep finished.
     */
    claimedAt: Schema.NullOr(Schema.Int),

    /**
     * Session key for durable prefix work, independent of the upload row.
     */
    sweepPrefix: Schema.NullOr(Schema.String),

    /**
     * Upload session a prefix-sweep row stands for; no foreign key.
     */
    sweepUploadId: Schema.NullOr(Schema.String),

    /**
     * Monotonic reset counter fencing stale sweep completions.
     */
    sweepGeneration: Schema.Int,

    /**
     * 1 when a trigger queued the key after a row stopped referencing it: the object's put had
     * returned, so no put of the key can still land and one delete suffices. 0 for a writer's own
     * intent, kept as a tombstone.
     */
    writerDone: Schema.Int,
  },
  ['createdAt', 'sweepGeneration', 'writerDone'],
);

/**
 * Durable cursor of the bounded Docker R2 orphan reconciliation.
 */
export const dockerObjectReconciliation = table(
  'docker_object_reconciliation',
  {
    /**
     * Singleton row identity.
     */
    id: Schema.Int,
    /**
     * Opaque R2 cursor; empty starts a new pass.
     */
    cursor: Schema.String,
    /**
     * Global generation allocator; retained when individual prefix rows retire.
     */
    sweepGeneration: Schema.Int,
    /**
     * Consecutive failed listings from the stored cursor; a few reset the cursor.
     */
    listFailures: Schema.Int,
  },
  ['id', 'cursor', 'sweepGeneration', 'listFailures'],
);

/**
 * Indexed references maintained transactionally by upload chunk JSON triggers.
 */
export const dockerUploadChunkObjects = table(
  'docker_upload_chunk_objects',
  {
    /**
     * Exact recorded object key, including legacy keys outside the session prefix.
     */
    objectKey: Schema.String,
    /**
     * Owning session; shared legacy keys may have several owners.
     */
    uploadId: Schema.String,
  },
  [],
);

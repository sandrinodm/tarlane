import type { DatabaseError } from '@tarlane/db/d1';

import { Database } from '@tarlane/db/d1';
import { ObjectStorage } from '@tarlane/storage';
import { Clock, Effect, Schema } from 'effect';

/**
 * Maximum lifetime of an object writer, in seconds, before its put is aborted.
 */
export const MAX_OBJECT_WRITER_SECONDS = 6 * 60 * 60;

/**
 * Manifest puts have a shorter lifetime because their bodies are already bounded in memory.
 */
export const MAX_MANIFEST_WRITER_SECONDS = 10 * 60;

/**
 * Runs a put under an absolute Clock deadline in milliseconds. Expiry frees the writer: it fails
 * with `ObjectIntentLost`, and closing the put's scope errors the body stream, so a put still
 * reading it rejects. It cannot stop a put whose body R2 has already read; such a put may still
 * land, and only the cleanup's tombstone covers it first; the persistent R2 reconciliation catches
 * arrivals after that tombstone retires, once the object's uploaded timestamp is a day old.
 */
export const writeBeforeDeadline = Effect.fn('ObjectIntents.writeBeforeDeadline')(function* <
  A,
  E,
  R,
>(write: Effect.Effect<A, E, R>, deadline: number) {
  const remaining = deadline - (yield* Clock.currentTimeMillis);
  if (remaining <= 0) {
    return yield* new ObjectIntentLost();
  }

  return yield* write.pipe(
    Effect.timeoutOrElse({
      duration: remaining,
      orElse: () => Effect.fail(new ObjectIntentLost()),
    }),
  );
});

/**
 * Name of the CHECK constraint on `docker_object_publication_guards`: a publication batch fails
 * with it when its object's intent is missing or claimed by cleanup.
 */
const OBJECT_INTENT_CONSTRAINT = 'docker_object_intent_present';

/**
 * Raised when a publication batch was refused because the scheduled cleanup claimed (or already
 * retired) the intent of the object it was about to publish. Nothing was published; retrying the
 * request writes a fresh object.
 */
export class ObjectIntentLost extends Schema.TaggedError<ObjectIntentLost>()(
  'ObjectIntentLost',
  {},
) {}

/**
 * Aborts publication atomically when cleanup claimed or removed the object's intent. The named
 * CHECK guard makes D1 roll back the entire batch, so a refused batch also leaves the intent where
 * it was: a batch only takes its intent off the queue when it commits.
 */
export function objectPublicationGuard(d1: D1Database, key: string): D1PreparedStatement {
  return d1
    .prepare(`
    INSERT INTO docker_object_publication_guards (intent)
    SELECT 0 WHERE NOT EXISTS (
      SELECT 1 FROM docker_object_deletions WHERE object_key = ? AND claimed_at IS NULL
    )
  `)
    .bind(key);
}

/**
 * Turns the failure of {@link objectPublicationGuard} into {@link ObjectIntentLost}; any other
 * database failure passes through unchanged.
 */
export function refineIntentLoss(error: DatabaseError): DatabaseError | ObjectIntentLost {
  let current: unknown = error.cause;
  while (current instanceof Error) {
    if (current.message.includes(OBJECT_INTENT_CONSTRAINT)) {
      return new ObjectIntentLost();
    }

    current = current.cause;
  }

  return error;
}

/**
 * Retires a writer's own object after a failure, through the same atomic claim the scheduled
 * cleanup uses: the claim only succeeds while no manifest or blob row references the key, and R2 is
 * only touched when it did.
 *
 * A publication batch whose reply was lost has either committed first (it took the intent off the
 * queue, so nothing is claimed and the published object stays) or it runs after the claim and the
 * publication guard rolls it back. Any other outcome (a failed or ambiguous claim, a failed R2
 * delete) deletes nothing more and leaves the key to the scheduled cleanup.
 *
 * A missing intent is re-created only when the key is unreferenced, covering a put that settled
 * after its final tombstone was removed. The claimed row stays queued: a put that was still in
 * flight when the writer gave up may land later, and the cleanup deletes the key again before it
 * drops the row.
 */
export const retireOwnObject = Effect.fnUntraced(
  function* (key: string) {
    const database = yield* Database;
    const storage = yield* ObjectStorage;
    const claimed = yield* database.d1('dockerObjects.claimOwn', (d1) =>
      d1
        .prepare(
          `
          INSERT INTO docker_object_deletions (object_key, claimed_at)
          SELECT ?, unixepoch()
          WHERE NOT EXISTS (SELECT 1 FROM docker_manifests m WHERE m.r2_key = ?)
            AND NOT EXISTS (SELECT 1 FROM docker_blobs b WHERE b.r2_key = ?)
          ON CONFLICT(object_key) DO UPDATE SET claimed_at = COALESCE(claimed_at, unixepoch())
          WHERE upload_id IS NULL AND sweep_prefix IS NULL
            AND NOT EXISTS (SELECT 1 FROM docker_manifests m WHERE m.r2_key = ?)
            AND NOT EXISTS (SELECT 1 FROM docker_blobs b WHERE b.r2_key = ?)
          RETURNING object_key
        `,
        )
        .bind(key, key, key, key, key)
        .first<{ object_key: string }>(),
    );
    if (claimed === null) {
      return;
    }

    yield* storage.delete([key]);
  },
  Effect.catchCause((cause) =>
    Effect.logWarning(
      'docker failed writer object cleanup failed; left to the scheduled cleanup',
      cause,
    ).pipe(Effect.annotateLogs({ event: 'docker.object.writer_cleanup_failed' })),
  ),
);

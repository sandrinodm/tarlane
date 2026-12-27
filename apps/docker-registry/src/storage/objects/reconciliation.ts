import { Database } from '@tarlane/db/d1';
import { ObjectStorage } from '@tarlane/storage';
import { Effect, Ref } from 'effect';

import { noObjectReferenceSql } from '../uploads/objects.ts';
import { DOCKER_OBJECT_NAMESPACES } from './keys.ts';

/**
 * Objects must be older than the six-hour writer lifetime plus ample grace.
 */
const SAFE_OBJECT_AGE_SECONDS = 24 * 60 * 60;

/**
 * Milliseconds in one second, to convert the object listing's timestamps to seconds.
 */
const MILLIS_PER_SECOND = 1000;

/**
 * Bounds both listed objects and claimed/deleted objects in one invocation: one R2 list call
 * returns at most 1,000 keys, and one R2 delete call takes as many. Registry keys are built from
 * validated ASCII repository names (at most 255 characters) and digests, so the claim's single JSON
 * parameter stays well under a megabyte, below D1's 2 MB value limit.
 */
const RECONCILIATION_PAGE_KEYS = 1000;

/**
 * The only prefix listed: Docker objects share the `Artifacts` bucket with npm.
 */
const RECONCILIATION_PREFIX = 'docker/';

/**
 * Explicit allow-list of the registry's key namespaces: blob copies, manifest generations and
 * upload session/chunk objects. A listed key outside these is never a candidate, whatever else
 * shares the prefix.
 */
const RECONCILED_NAMESPACES = DOCKER_OBJECT_NAMESPACES;

/**
 * Consecutive failed listings from a stored cursor after which the cursor is dropped, so an invalid
 * or expired cursor cannot stop reconciliation for good.
 */
const LIST_FAILURES_BEFORE_RESET = 3;

/**
 * Finds late puts after their tombstones expired. One persistent R2 cursor traverses all Docker
 * namespaces, wrapping after the last page. The conditional insert is the deletion claim:
 * publication requires an unclaimed intent, so a delayed publication cannot race past it. Existing
 * queue work is left alone, and so are the chunks of an ended session the upload cleanup still has
 * to sweep: those are routine, not leaks. Upload references use exact keys in a trigger-maintained
 * index, including legacy keys.
 *
 * Returns the number of objects deleted. A nonzero value means a late put or a leak, so every run
 * logs `docker.cleanup.reconcile` with its counts.
 */
export const reconcileDockerObjects = Effect.fn('reconcileDockerObjects')(function* (
  now: number,
  budget: Ref.Ref<number>,
) {
  const database = yield* Database;
  const storage = yield* ObjectStorage;
  const remaining = yield* Ref.get(budget);
  if (remaining <= 0) {
    return 0;
  }

  const position = yield* database.d1('dockerReconciliation.cursor', (d1) =>
    d1
      .prepare('SELECT cursor FROM docker_object_reconciliation WHERE id = 1')
      .first<{ cursor: string }>(),
  );
  const cursor = position?.cursor ?? '';
  const listOptions: R2ListOptions = {
    prefix: RECONCILIATION_PREFIX,
    limit: Math.min(RECONCILIATION_PAGE_KEYS, remaining),
  };
  if (cursor !== '') {
    listOptions.cursor = cursor;
  }

  const page = yield* storage
    .list(listOptions)
    .pipe(Effect.tapError(() => (cursor === '' ? Effect.void : recordListFailure(cursor))));
  const candidates = page.objects.flatMap((object) => {
    if (object.uploaded.getTime() > (now - SAFE_OBJECT_AGE_SECONDS) * MILLIS_PER_SECOND) {
      return [];
    }

    if (!RECONCILED_NAMESPACES.some((namespace) => object.key.startsWith(namespace))) {
      return [];
    }

    const chunkAt = object.key.lastIndexOf('.chunks/');
    const session = chunkAt < 0 ? object.key : object.key.slice(0, chunkAt);
    return [{ key: object.key, session }];
  });
  let reconciled = 0;
  if (candidates.length > 0) {
    const claimed = yield* database.d1('dockerReconciliation.claim', (d1) =>
      d1
        .prepare(`
        INSERT INTO docker_object_deletions (object_key, claimed_at, created_at, writer_done)
        SELECT json_extract(c.value, '$.key'), ?1, ?1, 1 FROM json_each(?2) c
        WHERE ${noObjectReferenceSql("json_extract(c.value, '$.key')")}
          AND NOT EXISTS (
            SELECT 1 FROM docker_object_deletions intent
            WHERE intent.object_key = json_extract(c.value, '$.key')
          )
          AND NOT EXISTS (
            SELECT 1 FROM docker_object_deletions marker
            WHERE marker.object_key >= json_extract(c.value, '$.session') || '.writes/'
              AND marker.object_key < json_extract(c.value, '$.session') || '.writes0'
              AND marker.upload_id IS NOT NULL
          )
          AND NOT EXISTS (
            SELECT 1 FROM docker_uploads ended
            WHERE ended.r2_key = json_extract(c.value, '$.session') AND ended.cleanup_pending = 1
          )
        ON CONFLICT(object_key) DO NOTHING
        RETURNING object_key
      `)
        .bind(now, JSON.stringify(candidates))
        .all<{ object_key: string }>(),
    );
    const keys = claimed.results.map((row) => row.object_key);
    if (keys.length > 0) {
      yield* Ref.update(budget, (value) => value - keys.length);
      yield* storage.delete(keys);
      reconciled = keys.length;
      yield* database.d1('dockerReconciliation.done', (d1) =>
        d1
          .prepare(`DELETE FROM docker_object_deletions
          WHERE object_key IN (SELECT value FROM json_each(?)) AND claimed_at = ? AND writer_done = 1`)
          .bind(JSON.stringify(keys), now)
          .run(),
      );
    }
  }

  // Compare-and-swap keeps overlapping listings from moving the cursor backwards.
  yield* database.d1('dockerReconciliation.advance', (d1) =>
    d1
      .prepare(`INSERT INTO docker_object_reconciliation (id, cursor) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET cursor = excluded.cursor, list_failures = 0 WHERE cursor = ?`)
      .bind(page.truncated ? page.cursor : '', cursor)
      .run(),
  );
  yield* (reconciled > 0 ? Effect.logWarning : Effect.logInfo)(
    'docker reconciliation finished',
  ).pipe(
    Effect.annotateLogs({
      event: 'docker.cleanup.reconcile',
      listedObjects: page.objects.length,
      candidateObjects: candidates.length,
      reconciledObjects: reconciled,
      wrapped: !page.truncated,
    }),
  );
  return reconciled;
});

/**
 * Counts a failed listing from the stored cursor, and drops the cursor after
 * {@link LIST_FAILURES_BEFORE_RESET} consecutive failures so the next run starts a new pass.
 * Compare-and-swap leaves a cursor another run advanced meanwhile.
 */
const recordListFailure = Effect.fnUntraced(function* (cursor: string) {
  const database = yield* Database;
  const row = yield* database.d1('dockerReconciliation.listFailed', (d1) =>
    d1
      .prepare(`
        UPDATE docker_object_reconciliation
        SET list_failures = CASE WHEN list_failures + 1 >= ?1 THEN 0 ELSE list_failures + 1 END,
          cursor = CASE WHEN list_failures + 1 >= ?1 THEN '' ELSE cursor END
        WHERE id = 1 AND cursor = ?2
        RETURNING cursor
      `)
      .bind(LIST_FAILURES_BEFORE_RESET, cursor)
      .first<{ cursor: string }>(),
  );
  yield* Effect.logWarning('docker reconciliation listing failed').pipe(
    Effect.annotateLogs({
      event: 'docker.cleanup.reconcile_list_failed',
      cursorReset: row?.cursor === '',
    }),
  );
});

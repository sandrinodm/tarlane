import { hookDeliveries, publishAttempts, stagedVersions } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { ObjectStorage, StorageError } from '@tarlane/storage';
import { Effect } from 'effect';

import { HOOK_PAYLOAD_PREFIX, MAX_DELIVERY_AGE_SECONDS } from '../hooks/index.ts';

/**
 * Publish attempts still unfinished after this long are treated as abandoned, for example when a
 * Worker was evicted between R2 writes and D1 activation.
 */
const ABANDONED_PUBLISH_SECONDS = 24 * 60 * 60;

/**
 * Temporary upstream cache fill objects older than this are orphans: a fill that was killed before
 * it could clean up after itself.
 */
export const CACHE_FILL_ORPHAN_SECONDS = 24 * 60 * 60;

/**
 * Milliseconds in one second, for comparing a cutoff in Unix seconds with the millisecond upload
 * time of an R2 object.
 */
const MILLISECONDS_PER_SECOND = 1000;

/**
 * Where the orphan sweep keeps its place between runs. Outside `npm-cache/` so the sweep never
 * lists it and the cache never serves it.
 */
export const CACHE_FILL_SWEEP_CURSOR_KEY = 'npm-cache-sweep/cursor';

/**
 * Where the staged-object sweep keeps its place between runs.
 */
export const STAGED_SWEEP_CURSOR_KEY = 'sweep-cursors/_staged';

/**
 * Where the hook payload sweep keeps its place between runs.
 */
export const HOOK_PAYLOAD_SWEEP_CURSOR_KEY = 'sweep-cursors/hook-deliveries';

/**
 * Where the quarantine sweep keeps its place between runs.
 */
export const QUARANTINE_SWEEP_CURSOR_KEY = 'sweep-cursors/quarantine';

/**
 * Extra time a stored hook payload is kept after its delivery's maximum age before the sweep treats
 * it as an orphan.
 */
const HOOK_PAYLOAD_ORPHAN_GRACE_SECONDS = 24 * 60 * 60;

/**
 * Sweep window of one run.
 */
export type CacheFillSweepOptions = {
  /**
   * R2 list pages inspected by this run.
   */
  readonly maxPages: number;

  /**
   * Objects per list page.
   */
  readonly pageSize: number;
};

/**
 * Sweep window of one hook delivery cleanup run.
 */
export type HookDeliverySweepOptions = CacheFillSweepOptions & {
  /**
   * Expired delivery rows deleted by this run.
   */
  readonly rowLimit: number;
};

/**
 * Builds R2 list options without conditional spreads, omitting `cursor` on the first page.
 */
function buildListOptions(
  prefix: string,
  limit: number,
  cursor: string | undefined,
): R2ListOptions {
  if (cursor === undefined) {
    return { prefix, limit };
  }

  return { prefix, limit, cursor };
}

/**
 * Reads a sweep cursor stored in R2; a missing or empty object means "start from the beginning".
 *
 * A failing body read is a `StorageError` like any other R2 failure, not a defect.
 */
const readSweepCursor = Effect.fnUntraced(function* (key: string) {
  const storage = yield* ObjectStorage;
  const stored = yield* storage.get(key);
  if (stored === null) {
    return undefined;
  }

  const text = yield* Effect.tryPromise({
    try: () => stored.text(),
    catch: (cause) => new StorageError({ operation: 'getText', key, cause }),
  });
  return text.length === 0 ? undefined : text;
});

/**
 * Sweeps bounded pages of disposable objects. Keep the cursor behind a failed delete so the next
 * run retries it. A rejected cursor restarts the scan.
 */
const sweepTemporaryObjects = Effect.fnUntraced(function* (
  prefix: 'npm-cache/' | '_staging/',
  cursorKey: string,
  cutoffSeconds: number,
  options: CacheFillSweepOptions,
) {
  const storage = yield* ObjectStorage;
  const cutoff = cutoffSeconds * MILLISECONDS_PER_SECOND;
  let cursor = yield* readSweepCursor(cursorKey);
  let deleted = 0;
  for (let page = 0; page < options.maxPages; page += 1) {
    const listed = yield* storage.list(buildListOptions(prefix, options.pageSize, cursor)).pipe(
      // A cursor that R2 rejects must not wedge the sweep: forget it and start over next run.
      Effect.tapError(() =>
        cursor === undefined ? Effect.void : storage.delete(cursorKey).pipe(Effect.ignore),
      ),
    );
    const orphaned = listed.objects
      .filter(
        (object) =>
          (prefix === '_staging/' || object.key.includes('.fill-')) &&
          object.uploaded.getTime() < cutoff,
      )
      .map((object) => object.key);
    if (orphaned.length > 0) {
      yield* storage.delete(orphaned);
      deleted += orphaned.length;
    }

    if (!listed.truncated) {
      yield* storage.delete(cursorKey);
      return deleted;
    }

    cursor = listed.cursor;
  }

  if (cursor !== undefined) {
    yield* storage.put(cursorKey, cursor);
  }

  return deleted;
});

/**
 * A killed upstream fill can leave a temporary object alongside live cache entries.
 */
export const sweepOrphanedCacheFills = Effect.fn('sweepOrphanedCacheFills')(function* (
  now: number,
  options: CacheFillSweepOptions,
) {
  return yield* sweepTemporaryObjects(
    'npm-cache/',
    CACHE_FILL_SWEEP_CURSOR_KEY,
    now - CACHE_FILL_ORPHAN_SECONDS,
    options,
  );
});

/**
 * Activation never references staging keys. An interrupted or failed post-commit deletion can leave
 * them behind even on an active publish.
 */
export const sweepPublishCopies = Effect.fn('sweepPublishCopies')(function* (now: number) {
  return yield* sweepTemporaryObjects(
    '_staging/',
    'sweep-cursors/_staging',
    now - ABANDONED_PUBLISH_SECONDS,
    {
      maxPages: 2,
      pageSize: 500,
    },
  );
});

/**
 * Deletes `_staged/<id>/...` objects that no staged version row refers to.
 *
 * A staging request writes its objects before the row, so a Worker evicted in between, or a failed
 * cleanup, leaves objects the row-driven expiry never finds. Objects younger than
 * {@link ABANDONED_PUBLISH_SECONDS} are skipped: their request may still be about to insert the
 * row. Like the cache sweep, each run continues from the cursor the last one stored.
 */
export const sweepOrphanedStagedObjects = Effect.fn('sweepOrphanedStagedObjects')(function* (
  now: number,
  options: CacheFillSweepOptions,
) {
  const storage = yield* ObjectStorage;
  const database = yield* Database;
  const cutoff = (now - ABANDONED_PUBLISH_SECONDS) * MILLISECONDS_PER_SECOND;
  let cursor = yield* readSweepCursor(STAGED_SWEEP_CURSOR_KEY);
  let deleted = 0;
  for (let page = 0; page < options.maxPages; page += 1) {
    const listed = yield* storage
      .list(buildListOptions('_staged/', options.pageSize, cursor))
      .pipe(
        Effect.tapError(() =>
          cursor === undefined
            ? Effect.void
            : storage.delete(STAGED_SWEEP_CURSOR_KEY).pipe(Effect.ignore),
        ),
      );
    const old = listed.objects.filter((object) => object.uploaded.getTime() < cutoff);
    const ids = [...new Set(old.map((object) => object.key.split('/')[1] ?? ''))].filter(
      (id) => id !== '',
    );
    const known = new Set<string>();
    for (const group of Sql.chunk(ids)) {
      const rows = yield* database.query('cleanup.stagedObjectRows', (db) =>
        Sql.rows(
          { id: stagedVersions.fields.id },
          db`SELECT "npm_staged_versions"."id"
FROM "npm_staged_versions"
WHERE "npm_staged_versions"."id" IN ${Sql.list(group)}`,
        ),
      );
      for (const row of rows) {
        known.add(row.id);
      }
    }

    const orphaned = old
      .filter((object) => !known.has(object.key.split('/')[1] ?? ''))
      .map((object) => object.key);
    if (orphaned.length > 0) {
      yield* storage.deleteQuietly(orphaned);
      deleted += orphaned.length;
    }

    if (!listed.truncated) {
      yield* storage.delete(STAGED_SWEEP_CURSOR_KEY);
      return deleted;
    }

    cursor = listed.cursor;
  }

  if (cursor !== undefined) {
    yield* storage.put(STAGED_SWEEP_CURSOR_KEY, cursor);
  }

  return deleted;
});

/**
 * Deletes hook delivery rows past {@link MAX_DELIVERY_AGE_SECONDS} that no dispatch run gave up
 * yet, with their stored payloads, and payload objects older than the maximum age plus a grace
 * period with no referencing row. The object pass also checks expired rows left by the bounded row
 * pass.
 *
 * Dispatch deletes rows and payloads itself on every final outcome; this only catches what an
 * evicted Worker or a failed delete left behind. Rows are deleted at most
 * {@link HookDeliverySweepOptions.rowLimit} per run, and the object listing continues from a stored
 * cursor like the other sweeps.
 */
export const sweepHookDeliveries = Effect.fn('sweepHookDeliveries')(function* (
  now: number,
  options: HookDeliverySweepOptions,
) {
  const database = yield* Database;
  const storage = yield* ObjectStorage;
  const expired = yield* database.query('cleanup.expiredHookDeliveries', (db) =>
    Sql.rows(
      { payloadKey: hookDeliveries.fields.payloadKey },
      db`DELETE FROM "npm_hook_deliveries"
WHERE "npm_hook_deliveries"."id" IN ${sql`(SELECT "npm_hook_deliveries"."id"
FROM "npm_hook_deliveries"
WHERE "npm_hook_deliveries"."created_at" < ${now - MAX_DELIVERY_AGE_SECONDS} LIMIT ${options.rowLimit})`}
RETURNING "payload_key" AS "payloadKey"`,
    ),
  );
  yield* storage.deleteQuietly(expired.map((row) => row.payloadKey));

  const cutoff =
    (now - MAX_DELIVERY_AGE_SECONDS - HOOK_PAYLOAD_ORPHAN_GRACE_SECONDS) * MILLISECONDS_PER_SECOND;
  let cursor = yield* readSweepCursor(HOOK_PAYLOAD_SWEEP_CURSOR_KEY);
  let deleted = expired.length;
  for (let page = 0; page < options.maxPages; page += 1) {
    const listed = yield* storage
      .list(buildListOptions(HOOK_PAYLOAD_PREFIX, options.pageSize, cursor))
      .pipe(
        Effect.tapError(() =>
          cursor === undefined
            ? Effect.void
            : storage.delete(HOOK_PAYLOAD_SWEEP_CURSOR_KEY).pipe(Effect.ignore),
        ),
      );
    const oldKeys = listed.objects
      .filter((object) => object.uploaded.getTime() < cutoff)
      .map((object) => object.key);
    const referenced = new Set<string>();
    for (const group of Sql.chunk(oldKeys)) {
      const rows = yield* database.query('cleanup.hookPayloadRows', (db) =>
        Sql.rows(
          { key: hookDeliveries.fields.payloadKey },
          db`SELECT "npm_hook_deliveries"."payload_key" AS "key"
FROM "npm_hook_deliveries"
WHERE "npm_hook_deliveries"."payload_key" IN ${Sql.list(group)}`,
        ),
      );
      for (const row of rows) {
        referenced.add(row.key);
      }
    }

    const orphaned = oldKeys.filter((key) => !referenced.has(key));
    if (orphaned.length > 0) {
      yield* storage.deleteQuietly(orphaned);
      deleted += orphaned.length;
    }

    if (!listed.truncated) {
      yield* storage.delete(HOOK_PAYLOAD_SWEEP_CURSOR_KEY);
      return deleted;
    }

    cursor = listed.cursor;
  }

  if (cursor !== undefined) {
    yield* storage.put(HOOK_PAYLOAD_SWEEP_CURSOR_KEY, cursor);
  }

  return deleted;
});

/**
 * Maximum abandoned publish attempts handled per scheduled run.
 */
const ABANDONED_BATCH_SIZE = 100;

/**
 * R2 list page size for the quarantine sweep, R2's maximum.
 */
const QUARANTINE_LIST_LIMIT = 1000;

/**
 * R2 list pages inspected per scheduled quarantine sweep run.
 */
const QUARANTINE_MAX_PAGES = 5;

/**
 * How long yanked and unpublished artifacts stay recoverable under `quarantine/` before they are
 * deleted for good.
 */
export const QUARANTINE_RETENTION_SECONDS = 30 * 24 * 60 * 60;

/**
 * Claim old attempts before touching final objects. Activation checks the same state inside its
 * batch. A failed attempt retains its staging key until every delete succeeds, including after an
 * interrupted cleanup or a failed rollback.
 */
export const cleanupAbandonedPublishes = Effect.fnUntraced(function* (now: number) {
  const database = yield* Database;
  const storage = yield* ObjectStorage;
  const attempts = yield* database.query('cleanup.abandonedPublishes', (db) =>
    Sql.rows(
      {
        id: publishAttempts.fields.id,
        packageName: publishAttempts.fields.packageName,
        version: publishAttempts.fields.version,
      },
      db`UPDATE npm_publish_attempts
SET status = 'failed',
    error_code = CASE WHEN status = 'failed' THEN error_code ELSE 'E_ABANDONED' END,
    error_message = CASE WHEN status = 'failed' THEN error_message ELSE 'publish attempt abandoned' END,
    finished_at = COALESCE(finished_at, ${now}),
    r2_key = COALESCE(r2_key, '_staging/' || id || '/')
WHERE id IN (
  SELECT id FROM npm_publish_attempts
  WHERE started_at < ${now - ABANDONED_PUBLISH_SECONDS}
    AND (status IN ('started', 'r2_uploaded') OR (status = 'failed' AND r2_key IS NOT NULL))
  ORDER BY started_at LIMIT ${ABANDONED_BATCH_SIZE}
)
RETURNING id, package_name AS "packageName", version`,
    ),
  );
  for (const attempt of attempts) {
    for (const prefix of [
      `_staging/${attempt.id}/`,
      `packages/${encodeURIComponent(attempt.packageName)}/${attempt.version}/${attempt.id}/`,
    ]) {
      const listed = yield* storage.list({ prefix });
      if (listed.objects.length > 0) {
        yield* storage.delete(listed.objects.map((object) => object.key));
      }

      if (listed.truncated) {
        return yield* new StorageError({
          operation: 'cleanupPublish',
          key: prefix,
          cause: 'more objects remain',
        });
      }
    }
  }

  for (const ids of Sql.chunk(attempts.map((attempt) => attempt.id))) {
    yield* database.query(
      'cleanup.finishAbandonedPublishes',
      (db) =>
        db`UPDATE npm_publish_attempts SET r2_key = NULL
WHERE status = 'failed' AND id IN ${Sql.list(ids)}`,
    );
  }

  return attempts.length;
});

/**
 * Deletes quarantined artifacts older than the retention window.
 *
 * Yank and unpublish move artifacts under `quarantine/<event>/`; after the window they cannot be
 * recovered and only cost storage. Advances a persisted R2 list cursor across bounded pages per run
 * so large numbers of unexpired keys cannot starve expired keys sorted later.
 */
export const cleanupQuarantine = Effect.fn('cleanupQuarantine')(function* (
  now: number,
  options: CacheFillSweepOptions = {
    maxPages: QUARANTINE_MAX_PAGES,
    pageSize: QUARANTINE_LIST_LIMIT,
  },
) {
  const storage = yield* ObjectStorage;
  const cutoff = (now - QUARANTINE_RETENTION_SECONDS) * MILLISECONDS_PER_SECOND;
  let cursor = yield* readSweepCursor(QUARANTINE_SWEEP_CURSOR_KEY);
  let deleted = 0;
  for (let page = 0; page < options.maxPages; page += 1) {
    const listed = yield* storage
      .list(buildListOptions('quarantine/', options.pageSize, cursor))
      .pipe(
        Effect.tapError(() =>
          cursor === undefined
            ? Effect.void
            : storage.delete(QUARANTINE_SWEEP_CURSOR_KEY).pipe(Effect.ignore),
        ),
      );
    const expired = listed.objects
      .filter((object) => object.uploaded.getTime() < cutoff)
      .map((object) => object.key);
    if (expired.length > 0) {
      yield* storage.deleteQuietly(expired);
      deleted += expired.length;
    }

    if (!listed.truncated) {
      yield* storage.delete(QUARANTINE_SWEEP_CURSOR_KEY);
      return deleted;
    }

    cursor = listed.cursor;
  }

  if (cursor !== undefined) {
    yield* storage.put(QUARANTINE_SWEEP_CURSOR_KEY, cursor);
  }

  return deleted;
});

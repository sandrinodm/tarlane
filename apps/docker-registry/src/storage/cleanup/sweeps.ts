import { Database } from '@tarlane/db/d1';
import { Effect, Ref, Schema } from 'effect';

import { MAX_UPLOAD_WRITER_SECONDS } from '../uploads/errors.ts';
import { UPLOAD_OBJECT_PREFIX } from '../uploads/objects.ts';
import {
  OBJECT_DELETION_GRACE_SECONDS,
  CLEANUP_BATCH_SIZE,
  sweepSessionObjects,
} from './uploads.ts';

/**
 * Log message for a prefix sweep that failed and is retried by a later run.
 */
const ORPHANED_SWEEP_RETRY_MESSAGE = 'docker orphaned upload sweep failed; retrying in a later run';

/**
 * Most prefix-sweep rows of sessions that still exist and are clean that one statement retires
 * without touching R2.
 */
const CLEAN_SWEEPS_PER_RUN = 1000;

/**
 * Due prefix-sweep row fetched from `docker_object_deletions`.
 */
type DueSweepRow = {
  /**
   * Queue primary key (`<sessionKey>.sweep`).
   */
  object_key: string;

  /**
   * Session prefix to sweep.
   */
  sweep_prefix: string;

  /**
   * Timestamp of the first completed sweep, or null before it finishes.
   */
  claimed_at: number | null;

  /**
   * Monotonic generation protecting against concurrent marker resets.
   */
  sweep_generation: number;
};

/**
 * Inputs for settling one batch of prefix-sweep rows.
 */
type FinalizeSweepRowsInput = {
  /**
   * Current cleanup timestamp in Unix seconds.
   */
  readonly now: number;

  /**
   * Timestamp when first-swept rows become due for their final sweep.
   */
  readonly finalSweepAt: number;

  /**
   * Rows whose final sweep completed (or whose prefix is outside uploads) to remove.
   */
  readonly retired: ReadonlyArray<[string, number]>;

  /**
   * Rows whose first sweep completed and must wait for a final sweep.
   */
  readonly firstSwept: ReadonlyArray<[string, number]>;

  /**
   * Rows whose sweep failed and must move to the back of the queue.
   */
  readonly failed: ReadonlyArray<[string, number]>;
};

/**
 * Encodes `[key, generation]` tuples as JSON for D1 `json_each` parameters.
 */
const encodeSweepTokens = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.Number]))),
);

/**
 * Works through the prefix-sweep rows: one per upload session whose write markers were retired,
 * each standing for two more sweeps of that session's chunk prefix.
 */
export const sweepWritePrefixes = Effect.fnUntraced(function* (
  now: number,
  budget: Ref.Ref<number>,
) {
  const finalSweepAt = now + MAX_UPLOAD_WRITER_SECONDS + OBJECT_DELETION_GRACE_SECONDS;
  yield* advanceCleanSweeps(now, finalSweepAt);
  const dueRows = yield* selectDueSweeps(now);
  const rowsToSweep = dueRows.filter((row) => row.sweep_prefix.startsWith(UPLOAD_OBJECT_PREFIX));
  const { done, deferred } = yield* runSweepRounds(rowsToSweep, budget);
  const retired: Array<[string, number]> = dueRows
    .filter((row) => !row.sweep_prefix.startsWith(UPLOAD_OBJECT_PREFIX))
    .map((row) => [row.object_key, row.sweep_generation]);
  retired.push(
    ...done
      .filter((row) => row.claimed_at !== null)
      .map((row): [string, number] => [row.object_key, row.sweep_generation]),
  );
  const firstSwept = done
    .filter((row) => row.claimed_at === null)
    .map((row): [string, number] => [row.object_key, row.sweep_generation]);
  const failed = deferred.map((row): [string, number] => [row.object_key, row.sweep_generation]);
  if (retired.length === 0 && failed.length === 0 && firstSwept.length === 0) {
    return 0;
  }

  yield* finalizeSweepRows({ now, finalSweepAt, retired, firstSwept, failed });
  return done.length;
});

/**
 * Marks first-sweep rows done when their existing session row has already completed cleanup.
 */
const advanceCleanSweeps = Effect.fnUntraced(function* (now: number, finalSweepAt: number) {
  const database = yield* Database;
  yield* database.d1('dockerCleanup.cleanSweeps', (d1) =>
    d1
      .prepare(
        `
          UPDATE docker_object_deletions SET claimed_at = ?, created_at = ?
          WHERE object_key IN (
            SELECT d.object_key FROM docker_object_deletions d
            WHERE d.sweep_prefix IS NOT NULL AND d.created_at <= ? AND d.claimed_at IS NULL
              AND EXISTS (
                SELECT 1 FROM docker_uploads u WHERE u.id = d.sweep_upload_id
                  AND u.cleanup_pending = 0 AND u.status IN ('committed', 'cancelled', 'failed')
              )
            ORDER BY d.created_at, d.object_key
            LIMIT ?
          )
        `,
      )
      .bind(now, finalSweepAt, now, CLEAN_SWEEPS_PER_RUN)
      .run(),
  );
});

/**
 * Loads one page of due prefix-sweep rows that need an R2 prefix sweep.
 */
const selectDueSweeps = Effect.fnUntraced(function* (now: number) {
  const database = yield* Database;
  const rows = yield* database.d1('dockerCleanup.orphanedSweeps', (d1) =>
    d1
      .prepare(
        `
          SELECT d.object_key, d.sweep_prefix, d.claimed_at, d.sweep_generation FROM docker_object_deletions d
          WHERE d.sweep_prefix IS NOT NULL AND d.created_at <= ?
            AND (d.claimed_at IS NOT NULL OR NOT EXISTS (SELECT 1 FROM docker_uploads u WHERE u.id = d.sweep_upload_id))
            AND NOT EXISTS (
              SELECT 1 FROM docker_uploads active
              WHERE active.r2_key = d.sweep_prefix AND active.status IN ('started', 'receiving')
            )
          ORDER BY d.created_at, d.object_key
          LIMIT ?
        `,
      )
      .bind(now, CLEANUP_BATCH_SIZE)
      .all<DueSweepRow>(),
  );
  return rows.results;
});

/**
 * Repeatedly sweeps prefixes that still yielded deletable chunks until an empty confirmation pass
 * succeeds or the run budget is spent.
 */
const runSweepRounds = Effect.fnUntraced(function* (
  rowsToSweep: ReadonlyArray<DueSweepRow>,
  budget: Ref.Ref<number>,
) {
  const done: Array<DueSweepRow> = [];
  const deferred: Array<DueSweepRow> = [];
  let pending = [...rowsToSweep];
  while (pending.length > 0 && (yield* Ref.get(budget)) > 1) {
    const swept = yield* sweepSessionObjects(
      pending,
      (row) => row.sweep_prefix,
      budget,
      (row, error) =>
        Effect.logWarning(ORPHANED_SWEEP_RETRY_MESSAGE, error).pipe(
          Effect.annotateLogs({
            event: 'docker.cleanup.orphaned_upload_failed',
            key: row.sweep_prefix,
          }),
        ),
    );
    deferred.push(...swept.failed, ...swept.incomplete);
    // Confirm a complete listing with no deletable chunks after this round.
    // Listed keys that still have another owner do not keep the sweep open.
    const needsConfirmation = new Set(swept.sweptChunks);
    done.push(...swept.done.filter((row) => !needsConfirmation.has(row)));
    pending = swept.sweptChunks;
  }

  return { done, deferred };
});

/**
 * Updates `docker_object_deletions` for retired, first-swept, and failed sweep rows.
 */
const finalizeSweepRows = Effect.fnUntraced(function* (input: FinalizeSweepRowsInput) {
  const database = yield* Database;
  const retiredJson = encodeSweepTokens(input.retired);
  const firstSweptJson = encodeSweepTokens(input.firstSwept);
  const failedJson = encodeSweepTokens(input.failed);
  yield* database.d1('dockerCleanup.orphanedSweepsDone', (d1) =>
    d1.batch([
      // A row a marker retirement reset to its first sweep meanwhile stays.
      d1
        .prepare(
          `
            DELETE FROM docker_object_deletions
            WHERE object_key IN (SELECT json_extract(value, '$[0]') FROM json_each(?))
              AND (object_key, sweep_generation) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))
              AND (claimed_at IS NOT NULL OR substr(sweep_prefix, 1, 15) <> 'docker/uploads/')
          `,
        )
        .bind(retiredJson, retiredJson),
      d1
        .prepare(
          `
            UPDATE docker_object_deletions SET claimed_at = ?, created_at = ?
            WHERE object_key IN (SELECT json_extract(value, '$[0]') FROM json_each(?))
              AND (object_key, sweep_generation) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)) AND claimed_at IS NULL
          `,
        )
        .bind(input.now, input.finalSweepAt, firstSweptJson, firstSweptJson),
      d1
        .prepare(
          `UPDATE docker_object_deletions SET created_at = ? WHERE object_key IN (SELECT json_extract(value, '$[0]') FROM json_each(?))
              AND (object_key, sweep_generation) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))`,
        )
        .bind(input.now, failedJson, failedJson),
    ]),
  );
});

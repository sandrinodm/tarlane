import { decodeInput } from '@/server/runtime/bridge.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { AuditLogs } from '@/server/services/audit-logs.service.ts';
import { nowSeconds } from '@/server/utils.server.ts';
import { attachments, publishAttempts } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { ObjectStorage } from '@tarlane/storage';
import { Effect, Schema } from 'effect';

import type { MaintenanceResult } from './model.ts';

/**
 * Statuses a stale attempt may be in when cleanup claims it. Failed attempts are left to the npm
 * registry's scheduled sweep, which removes the objects they still name.
 */
const STALE_STATUSES = ['started', 'r2_uploaded'] as const;

/**
 * Shortest age, in seconds, that cleanup accepts for an attempt.
 */
const MIN_OLDER_THAN_SECONDS = 60;

/**
 * Longest age, in seconds, that cleanup accepts for an attempt (30 days).
 */
const MAX_OLDER_THAN_SECONDS = 60 * 60 * 24 * 30;

/**
 * Age, in seconds, that cleanup uses when the request does not give one (one hour).
 */
const DEFAULT_OLDER_THAN_SECONDS = 60 * 60;

/**
 * Most attempts one cleanup run handles.
 */
const MAX_CLEANUP_LIMIT = 200;

/**
 * Number of attempts one cleanup run handles when the request does not give one.
 */
const DEFAULT_CLEANUP_LIMIT = 50;

/**
 * Failure message stored on the attempts that cleanup marks failed.
 */
const CLEANUP_FAILURE_MESSAGE = 'publish attempt cleaned up from dashboard';

/**
 * Request schema for publish-attempt cleanup operations.
 */
const CleanupSchema = Schema.Struct({
  /**
   * Minimum age of stale publish attempts in seconds.
   */
  olderThanSeconds: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: MIN_OLDER_THAN_SECONDS, maximum: MAX_OLDER_THAN_SECONDS }),
  ).pipe(Schema.withDecodingDefaultType(Effect.succeed(DEFAULT_OLDER_THAN_SECONDS))),

  /**
   * Maximum number of stale publish attempts to process.
   */
  limit: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 1, maximum: MAX_CLEANUP_LIMIT }),
  ).pipe(Schema.withDecodingDefaultType(Effect.succeed(DEFAULT_CLEANUP_LIMIT))),

  /**
   * When true, counts stale attempts without modifying rows or deleting objects.
   */
  dryRun: Schema.Boolean.pipe(Schema.withDecodingDefaultType(Effect.succeed(true))),
});

/**
 * Cleans stale publish attempts and returns maintenance counters.
 *
 * Guarded by the administrator check, which runs after the input is decoded and before any query.
 */
export const cleanupPublishAttemptsHandler = Effect.fn(
  'publishAttempts.cleanupPublishAttemptsHandler',
)(function* (input: unknown) {
  const data = yield* decodeInput(CleanupSchema)(input);
  const user = yield* (yield* CurrentUser).admin;
  const storage = yield* ObjectStorage;
  const audit = yield* AuditLogs;

  const candidates = yield* listStaleAttempts(data.olderThanSeconds, data.limit);
  if (data.dryRun) {
    return {
      dryRun: true,
      olderThanSeconds: data.olderThanSeconds,
      limit: data.limit,
      scanned: candidates.length,
      attemptsUpdated: 0,
      r2Deleted: 0,
      r2Skipped: 0,
    } satisfies MaintenanceResult;
  }

  const now = yield* nowSeconds;
  const claimedCandidateIds: Array<string> = [];
  let r2Deleted = 0;
  let r2Skipped = 0;

  // Sequential on purpose: each candidate is claimed before its object is touched.
  for (const candidate of candidates) {
    const claimed = yield* claimAttempt(candidate.id, now);
    if (claimed === undefined) {
      continue;
    }

    claimedCandidateIds.push(claimed.id);
    if (candidate.r2Key !== null) {
      const deleted = yield* deleteObjectIfUnused(storage, candidate.r2Key);
      if (deleted) {
        r2Deleted += 1;
      } else {
        r2Skipped += 1;
      }
    }
  }

  yield* audit.write({
    eventType: 'maintenance.publish_cleanup',
    actor: { userId: user.id, label: user.email },
    targetType: 'system',
    targetId: 'maintenance.publish_cleanup',
    payload: { candidateIds: claimedCandidateIds, r2Deleted, r2Skipped },
  });

  return {
    dryRun: false,
    olderThanSeconds: data.olderThanSeconds,
    limit: data.limit,
    scanned: candidates.length,
    attemptsUpdated: claimedCandidateIds.length,
    r2Deleted,
    r2Skipped,
  } satisfies MaintenanceResult;
});

/**
 * Loads up to `limit` attempts that are older than `olderThanSeconds` and still in a stale status.
 */
const listStaleAttempts = Effect.fnUntraced(function* (olderThanSeconds: number, limit: number) {
  const cutoff = (yield* nowSeconds) - olderThanSeconds;
  return yield* db('publishAttempts.listStale', (client) =>
    Sql.readRows(
      publishAttempts,
      client`SELECT *
FROM "npm_publish_attempts"
WHERE (("npm_publish_attempts"."status" IN ${Sql.list([...STALE_STATUSES])}) AND ("npm_publish_attempts"."started_at" <= ${cutoff}))
ORDER BY "npm_publish_attempts"."started_at", "npm_publish_attempts"."id" LIMIT ${Math.min(Math.max(limit, 1), MAX_CLEANUP_LIMIT)}`,
    ),
  );
});

/**
 * Marks a stale attempt as failed. Returns the attempt when it was in one of `STALE_STATUSES` at
 * the time of the update, and `undefined` when it was not.
 */
const claimAttempt = Effect.fnUntraced(function* (attemptId: string, now: number) {
  const claimed = yield* db('publishAttempts.claim', (client) =>
    Sql.rows(
      { id: publishAttempts.fields.id },
      client`UPDATE "npm_publish_attempts" SET "status" = ${'failed'}, "error_code" = ${'E_PUBLISH_CLEANED_UP'}, "error_message" = ${CLEANUP_FAILURE_MESSAGE}, "finished_at" = ${now}
WHERE (("npm_publish_attempts"."id" = ${attemptId}) AND ("npm_publish_attempts"."status" IN ${Sql.list([...STALE_STATUSES])}))
RETURNING "id"`,
    ),
  );
  return claimed[0];
});

/**
 * Deletes an attempt's object unless a live package version still uses it. Returns whether the
 * object was deleted. A failed delete is logged and does not stop the run: the attempt keeps its
 * object key, so the npm registry's scheduled sweep deletes the object later.
 */
const deleteObjectIfUnused = Effect.fnUntraced(function* (
  storage: ObjectStorage['Service'],
  r2Key: string,
) {
  const liveAttachment = yield* db('attachments.findLive', (client) =>
    Sql.first(
      { id: attachments.fields.id },
      client`SELECT "npm_attachments"."id"
FROM "npm_attachments"
INNER JOIN "npm_package_versions" ON (("npm_package_versions"."package_name" = "npm_attachments"."package_name") AND ("npm_package_versions"."version" = "npm_attachments"."version"))
WHERE (("npm_attachments"."r2_key" = ${r2Key}) AND ("npm_package_versions"."status" = ${'active'})) LIMIT ${1}`,
    ),
  );
  if (liveAttachment === undefined) {
    return yield* storage.delete(r2Key).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning('stale upload could not be deleted', error).pipe(
          Effect.annotateLogs({ event: 'maintenance.publish_cleanup.delete_failed' }),
          Effect.as(false),
        ),
      ),
    );
  }

  return false;
});

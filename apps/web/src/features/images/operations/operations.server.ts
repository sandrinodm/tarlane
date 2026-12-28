import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { ResponseHeaders } from '@/server/runtime/request.server.ts';
import { nowSeconds } from '@/server/utils.server.ts';
import { dockerPushAttempts, dockerRepositoryBlobs, dockerUploads } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Schema } from 'effect';

import type { DockerOperationsSnapshot } from './model.ts';

/**
 * Rows shown in each recent-activity list: expired uploads and failed pushes.
 */
const OPERATION_LIST_LIMIT = 20;

/**
 * Snapshot queries that may run at the same time.
 */
const SNAPSHOT_QUERY_CONCURRENCY = 4;

/**
 * Returns Docker registry operational state for dashboard operators.
 *
 * Guarded by the signed-in user check, which runs before the response header is set and before any
 * query.
 */
export const getDockerOperationsSnapshotHandler = Effect.fn(
  'dockerOperations.getDockerOperationsSnapshotHandler',
)(function* () {
  yield* (yield* CurrentUser).required;
  yield* (yield* ResponseHeaders).set('cache-control', 'private, no-store');
  const now = yield* nowSeconds;
  // Aggregate in SQL so the response never loads whole tables into the Worker.
  const [blobTotals, manifestTotals, uploadTotals, uploads, failedPushes] = yield* Effect.all(
    [
      blobTotalsQuery(),
      manifestTotalsQuery(),
      expiredUploadTotalsQuery(now),
      expiredUploadsQuery(now),
      failedPushesQuery(),
    ],
    { concurrency: SNAPSHOT_QUERY_CONCURRENCY },
  );
  const blobBytes = blobTotals?.blobBytes ?? 0;
  const linkedBlobBytes = blobTotals?.linkedBlobBytes ?? 0;
  const softDeletedManifests = manifestTotals?.softDeleted ?? 0;
  return {
    storage: {
      blobBytes,
      manifestBytes: manifestTotals?.manifestBytes ?? 0,
      linkedBlobBytes,
      unreferencedBlobBytes: blobBytes - linkedBlobBytes,
      softDeletedManifests,
      cleanupCandidates:
        (blobTotals?.unreferencedBlobs ?? 0) + softDeletedManifests + (uploadTotals?.expired ?? 0),
    },
    uploads,
    failedPushes,
  } satisfies DockerOperationsSnapshot;
});

/**
 * Sums blob sizes, sums the bytes of blobs a repository links to, and counts the unlinked blobs.
 */
function blobTotalsQuery() {
  return db('dockerBlobs.totals', (client) => {
    const linkedDigests = Sql.rows(
      { digest: dockerRepositoryBlobs.fields.blobDigest },
      client`SELECT "docker_repository_blobs"."blob_digest" AS "digest"
FROM "docker_repository_blobs"`,
    );
    return Sql.first(
      {
        blobBytes: Schema.Number,
        linkedBlobBytes: Schema.Number,
        unreferencedBlobs: Schema.Number,
      },
      client`SELECT coalesce(sum("docker_blobs"."size"), 0) AS "blobBytes", coalesce(sum(case when "docker_blobs"."digest" IN ${Sql.list(linkedDigests)} then "docker_blobs"."size" else 0 end), 0) AS "linkedBlobBytes", coalesce(sum(case when "docker_blobs"."digest" IN ${Sql.list(linkedDigests)} then 0 else 1 end), 0) AS "unreferencedBlobs"
FROM "docker_blobs"`,
    );
  });
}

/**
 * Sums manifest sizes and counts the soft-deleted manifests.
 */
function manifestTotalsQuery() {
  return db('dockerManifests.totals', (client) =>
    Sql.first(
      { manifestBytes: Schema.Number, softDeleted: Schema.Number },
      client`SELECT coalesce(sum("docker_manifests"."size"), 0) AS "manifestBytes", coalesce(sum(case when "docker_manifests"."deleted_at" is not null then 1 else 0 end), 0) AS "softDeleted"
FROM "docker_manifests"`,
    ),
  );
}

/**
 * Matches uploads that are past their expiry and not finished.
 */
function expiredUpload(now: number) {
  return sql`(("docker_uploads"."expires_at" < ${now}) AND ("docker_uploads"."status" IN ${Sql.list(['started', 'receiving', 'failed'])}))`;
}

/**
 * Counts every upload that is past its expiry and not finished, beyond the rows the list shows.
 */
function expiredUploadTotalsQuery(now: number) {
  return db('dockerUploads.countExpired', (client) =>
    Sql.first(
      { expired: Schema.Number },
      client`SELECT count(*) AS "expired"
FROM "docker_uploads"
WHERE ${expiredUpload(now)}`,
    ),
  );
}

/**
 * Lists the most recently updated uploads that are past their expiry and not finished.
 */
function expiredUploadsQuery(now: number) {
  return db('dockerUploads.listExpired', (client) =>
    Sql.rows(
      {
        id: dockerUploads.fields.id,
        repositoryName: dockerUploads.fields.repositoryName,
        status: dockerUploads.fields.status,
        byteOffset: dockerUploads.fields.byteOffset,
        expiresAt: dockerUploads.fields.expiresAt,
        updatedAt: dockerUploads.fields.updatedAt,
        expectedDigest: dockerUploads.fields.expectedDigest,
        errorCode: dockerUploads.fields.errorCode,
      },
      client`SELECT "docker_uploads"."id",
  "docker_uploads"."repository_name" AS "repositoryName",
  "docker_uploads"."status",
  "docker_uploads"."byte_offset" AS "byteOffset",
  "docker_uploads"."expires_at" AS "expiresAt",
  "docker_uploads"."updated_at" AS "updatedAt",
  "docker_uploads"."expected_digest" AS "expectedDigest",
  "docker_uploads"."error_code" AS "errorCode"
FROM "docker_uploads"
WHERE ${expiredUpload(now)}
ORDER BY "docker_uploads"."updated_at" DESC LIMIT ${OPERATION_LIST_LIMIT}`,
    ),
  );
}

/**
 * Lists the most recently started push attempts that failed.
 */
function failedPushesQuery() {
  return db('dockerPushAttempts.listFailed', (client) =>
    Sql.rows(
      {
        id: dockerPushAttempts.fields.id,
        repositoryName: dockerPushAttempts.fields.repositoryName,
        reference: dockerPushAttempts.fields.reference,
        status: dockerPushAttempts.fields.status,
        errorCode: dockerPushAttempts.fields.errorCode,
        errorMessage: dockerPushAttempts.fields.errorMessage,
        startedAt: dockerPushAttempts.fields.startedAt,
        finishedAt: dockerPushAttempts.fields.finishedAt,
      },
      client`SELECT "docker_push_attempts"."id",
  "docker_push_attempts"."repository_name" AS "repositoryName",
  "docker_push_attempts"."reference",
  "docker_push_attempts"."status",
  "docker_push_attempts"."error_code" AS "errorCode",
  "docker_push_attempts"."error_message" AS "errorMessage",
  "docker_push_attempts"."started_at" AS "startedAt",
  "docker_push_attempts"."finished_at" AS "finishedAt"
FROM "docker_push_attempts"
WHERE "docker_push_attempts"."status" = ${'failed'}
ORDER BY "docker_push_attempts"."started_at" DESC LIMIT ${OPERATION_LIST_LIMIT}`,
    ),
  );
}

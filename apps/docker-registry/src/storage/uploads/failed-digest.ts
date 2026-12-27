import { Ids } from '@tarlane/crypto';
import { Database } from '@tarlane/db/d1';
import { Effect } from 'effect';

import type { EndedUpload, UploadRow } from './errors.ts';

import { deleteUploadObjects, logUploadCleanupFailure, truncatePushAttemptText } from './errors.ts';

/**
 * Error message stored and returned when uploaded bytes do not match the expected digest.
 */
const DIGEST_MISMATCH_MESSAGE = 'uploaded content digest did not match expected digest';

/**
 * Ends an upload session whose bytes failed digest verification: marks it failed, records the
 * attempt in the push ledger (best effort) and drops the temporary bytes so the client restarts
 * with a new upload instead of appending to a poisoned one.
 */
export const failUploadDigest = Effect.fn('UploadSessions.failUploadDigest')(function* (
  upload: UploadRow,
  expectedDigest: string,
) {
  const database = yield* Database;
  const ids = yield* Ids;
  // Ends the session only while it is active; a session another request ended
  // meanwhile is that request's to clean up.
  const ended = yield* database.d1('dockerUploads.failDigest', (d1) =>
    d1
      .prepare(
        `
          UPDATE docker_uploads
          SET status = 'failed', expected_digest = ?, error_code = 'DIGEST_INVALID', error_message = ?,
            cleanup_pending = 1, cleanup_generation = cleanup_generation + 1, updated_at = unixepoch()
          WHERE id = ? AND status IN ('started', 'receiving')
          RETURNING id, r2_key, r2_chunks_json, cleanup_generation
        `,
      )
      .bind(expectedDigest, DIGEST_MISMATCH_MESSAGE, upload.id)
      .first<EndedUpload>(),
  );
  const attemptId = yield* ids.uuid;
  yield* database
    .d1('dockerPushAttempts.failDigest', (d1) =>
      d1
        .prepare(
          `
            INSERT INTO docker_push_attempts (
              id,
              repository_name,
              credential_id,
              upload_id,
              reference,
              status,
              error_code,
              error_message,
              started_at,
              finished_at
            )
            VALUES (?, ?, ?, ?, ?, 'failed', 'DIGEST_INVALID', ?, unixepoch(), unixepoch())
          `,
        )
        .bind(
          attemptId,
          upload.repository_name,
          upload.credential_id,
          upload.id,
          truncatePushAttemptText(expectedDigest),
          DIGEST_MISMATCH_MESSAGE,
        )
        .run(),
    )
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning('docker failed push record write failed', cause).pipe(
          Effect.annotateLogs({ event: 'docker.upload.push_record_failed' }),
        ),
      ),
    );
  if (ended !== null) {
    yield* deleteUploadObjects(ended).pipe(logUploadCleanupFailure);
  }
});

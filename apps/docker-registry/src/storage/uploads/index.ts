import type { ObjectStorage } from '@tarlane/storage';

import { Ids } from '@tarlane/crypto';
import { Database } from '@tarlane/db/d1';
import { Context, Effect, Layer } from 'effect';

import type { Provided } from '../../runtime/provided.ts';
import type { EndedUpload, UploadRow } from './errors.ts';

import { nowSeconds } from '../../runtime/time.ts';
import { BlobStore } from '../objects/blobs.ts';
import { dockerUploadKey } from '../objects/keys.ts';
import { append } from './chunks.ts';
import { commit } from './commit.ts';
import {
  deleteUploadObjects,
  getUploadRow,
  logUploadCleanupFailure,
  MAX_ACTIVE_UPLOADS_PER_CREDENTIAL,
  MAX_UPLOAD_CHUNKS,
  MAX_UPLOAD_CHUNKS_JSON_BYTES,
  MAX_UPLOAD_WRITER_SECONDS,
  UploadBodyLengthError,
  UploadConflictError,
  UploadTooLargeError,
  UploadTooManySessionsError,
} from './errors.ts';

export {
  MAX_ACTIVE_UPLOADS_PER_CREDENTIAL,
  MAX_UPLOAD_CHUNKS,
  MAX_UPLOAD_CHUNKS_JSON_BYTES,
  MAX_UPLOAD_WRITER_SECONDS,
  UploadBodyLengthError,
  UploadConflictError,
  UploadTooLargeError,
};
export type { UploadRow };

/**
 * How long an upload session stays open before it expires, in seconds.
 */
const UPLOAD_SESSION_TTL_SECONDS = 24 * 60 * 60;

/**
 * Ensures Docker repository metadata exists before upload or manifest writes.
 */
export const ensureDockerRepository = Effect.fn('ensureDockerRepository')(function* (
  repository: string,
) {
  const namespace = repository.includes('/') ? repository.split('/')[0] : null;
  const database = yield* Database;
  yield* database.d1('dockerRepositories.ensure', (d1) =>
    d1
      .prepare(
        `
          INSERT OR IGNORE INTO docker_repositories (name, normalized_name, namespace)
          VALUES (?, ?, ?)
        `,
      )
      .bind(repository, repository, namespace)
      .run(),
  );
});

/**
 * Starts a durable Docker blob upload session.
 */
const start = Effect.fn('UploadSessions.start')(function* (
  repository: string,
  credentialId: string | null,
) {
  yield* ensureDockerRepository(repository);

  const database = yield* Database;
  const ids = yield* Ids;
  const id = yield* ids.uuid;
  const key = dockerUploadKey(id);
  const now = yield* nowSeconds;
  const expiresAt = now + UPLOAD_SESSION_TTL_SECONDS;
  const result = yield* database.d1('dockerUploads.start', (d1) =>
    d1
      .prepare(
        `
          INSERT INTO docker_uploads (id, repository_name, credential_id, r2_key, expires_at)
          SELECT ?, ?, ?, ?, ?
          WHERE ? IS NULL OR (
            SELECT COUNT(*)
            FROM docker_uploads
            WHERE credential_id = ? AND status IN ('started', 'receiving') AND expires_at > ?
          ) < ?
        `,
      )
      .bind(
        id,
        repository,
        credentialId,
        key,
        expiresAt,
        credentialId,
        credentialId,
        now,
        MAX_ACTIVE_UPLOADS_PER_CREDENTIAL,
      )
      .run(),
  );
  if (result.meta.changes === 0) {
    return yield* new UploadTooManySessionsError();
  }

  return {
    id,
    repository_name: repository,
    credential_id: credentialId,
    status: 'started',
    r2_key: key,
    r2_multipart_upload_id: null,
    r2_parts_json: '[]',
    r2_chunks_json: '[]',
    byte_offset: 0,
    expected_digest: null,
    commit_final_size: null,
  } satisfies UploadRow;
});

/**
 * Loads an active upload row by repository and UUID.
 */
const get = Effect.fn('UploadSessions.get')(function* (
  repository: string,
  uploadId: string,
  includeCommitted = false,
) {
  return yield* getUploadRow(repository, uploadId, includeCommitted);
});

/**
 * Cancels an upload and deletes temporary bytes.
 *
 * The session is cancelled, and flagged as owing the deletion of its objects, in one statement that
 * only applies while it is active; the chunks to delete are the ones that statement saw, so a PATCH
 * that published a chunk after the caller read the session is covered too. A failing deletion is
 * logged and left to the scheduled cleanup. A cancelled session cannot be appended to, so a PATCH
 * that was still writing cannot bring it back. Fails with `UploadConflictError` when another
 * request ended the session first.
 */
const cancel = Effect.fn('UploadSessions.cancel')(function* (upload: UploadRow) {
  const database = yield* Database;
  const ended = yield* database.d1('dockerUploads.cancel', (d1) =>
    d1
      .prepare(
        `
          UPDATE docker_uploads
          SET status = 'cancelled', cleanup_pending = 1, cleanup_generation = cleanup_generation + 1, updated_at = unixepoch()
          WHERE id = ? AND status IN ('started', 'receiving')
          RETURNING id, r2_key, r2_chunks_json, cleanup_generation
        `,
      )
      .bind(upload.id)
      .first<EndedUpload>(),
  );
  if (ended === null) {
    return yield* new UploadConflictError();
  }

  yield* deleteUploadObjects(ended).pipe(logUploadCleanupFailure);
  return undefined;
});

/**
 * Durable Docker blob upload sessions: starting, appending to, committing and cancelling uploads,
 * backed by D1 session rows and temporary R2 chunk objects.
 */
export class UploadSessions extends Context.Service<
  UploadSessions,
  {
    /**
     * Starts a durable upload session for a repository.
     */
    readonly start: Provided<typeof start>;

    /**
     * Loads an active upload row by repository and UUID, or null when it is unknown, committed,
     * cancelled or failed.
     */
    readonly get: Provided<typeof get>;

    /**
     * Appends a request chunk to temporary chunk-object storage and returns the new byte offset.
     */
    readonly append: Provided<typeof append>;

    /**
     * Commits an upload as a content-addressed blob, failing with `BlobDigestInvalid` or
     * `BlobDigestMismatch` when the bytes do not match.
     */
    readonly commit: Provided<typeof commit>;

    /**
     * Cancels an upload and deletes its temporary bytes.
     */
    readonly cancel: Provided<typeof cancel>;
  }
>()('@tarlane/docker-registry/UploadSessions') {
  /**
   * Builds the service on top of an existing `BlobStore`, which tests can replace. Construction
   * does no I/O and starts no fibers.
   */
  static readonly layerNoDeps: Layer.Layer<
    UploadSessions,
    never,
    Database | ObjectStorage | Ids | BlobStore
  > = Layer.effect(
    UploadSessions,
    Effect.gen(function* () {
      const context = yield* Effect.context<Database | ObjectStorage | Ids | BlobStore>();
      return UploadSessions.of({
        start: (repository, credentialId) =>
          start(repository, credentialId).pipe(Effect.provideContext(context)),
        get: (repository, uploadId, includeCommitted) =>
          get(repository, uploadId, includeCommitted).pipe(Effect.provideContext(context)),
        append: (...args) => append(...args).pipe(Effect.provideContext(context)),
        commit: (...args) => commit(...args).pipe(Effect.provideContext(context)),
        cancel: (upload) => cancel(upload).pipe(Effect.provideContext(context)),
      });
    }),
  );

  /**
   * Builds the service with its own `BlobStore`.
   */
  static readonly layer: Layer.Layer<UploadSessions, never, Database | ObjectStorage | Ids> =
    UploadSessions.layerNoDeps.pipe(Layer.provide(BlobStore.layer));
}

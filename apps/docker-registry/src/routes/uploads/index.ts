import { Database } from '@tarlane/db/d1';
import { isDigestAlgorithm, parseDigest, parseRepositoryName } from '@tarlane/oci';
import { ObjectStorage } from '@tarlane/storage';
import { Effect } from 'effect';

import type { AuthenticatedBearer } from '../../auth/bearer.ts';
import type { DockerRoute } from '../../runtime/http.ts';
import type { RouteServices } from '../../runtime/layer.ts';
import type { UploadRow } from '../../storage/uploads/index.ts';

import { reauthorizeRequest } from '../../auth/challenge.ts';
import { authenticateIncomingBearer } from '../../auth/request-auth.ts';
import { hasRequiredAccess } from '../../auth/scopes.ts';
import { dockerHeaders } from '../../http/headers.ts';
import { DockerConfig } from '../../runtime/config.ts';
import { DockerRegistryError } from '../../runtime/errors.ts';
import { webRequest } from '../../runtime/request.ts';
import { ensureDockerRepository, UploadSessions } from '../../storage/uploads/index.ts';
import { matchUploadPath } from '../path.ts';
import {
  blobCreatedResponse,
  blobUploadUnknown,
  digestMismatch,
  isExpectedContentRange,
  rangeNotSatisfiable,
  readBodyStreamWithinLimit,
  uploadCommitHandlers,
  uploadConflictHandlers,
  uploadLimitHandlers,
  uploadResponse,
  uploadTooLarge,
} from './http.ts';

/**
 * Docker blob upload routes.
 */
export const uploadRoute: DockerRoute = (method, path) => {
  const match = matchUploadPath(path);
  if (match === null) {
    return null;
  }

  if (method === 'POST' && match.uploadId === null) {
    return handleStartUpload(match.repository);
  }

  if (match.uploadId === null) {
    return null;
  }

  if (method === 'PATCH') {
    return handlePatchUpload(match.repository, match.uploadId);
  }

  if (method === 'GET' || method === 'HEAD') {
    return handleUploadStatus(match.repository, match.uploadId);
  }

  if (method === 'PUT') {
    return handleCommitUpload(match.repository, match.uploadId);
  }

  if (method === 'DELETE') {
    return handleCancelUpload(match.repository, match.uploadId);
  }

  return null;
};

/**
 * Minimum chunk size advertised to clients that upload in chunks.
 *
 * Cloudflare rejects request bodies above the plan limit (100 MB on Free and Pro), so large layers
 * only fit through chunked PATCH uploads. Clients such as regctl default to 1 MiB chunks, which
 * turns a large layer into thousands of requests and R2 objects; advertising a bigger minimum makes
 * them send fewer, larger chunks. 32 MiB stays well under every plan's limit and at the cap oras-go
 * honours before it falls back to a single monolithic upload.
 */
const CHUNK_MIN_LENGTH = 32 * 1024 * 1024;

/**
 * Starts a resumable upload, mounts a blob from another repository, or commits a monolithic upload.
 */
const handleStartUpload = Effect.fnUntraced(function* (repository: string) {
  const url = new URL((yield* webRequest).url);
  const bearer = yield* authenticateIncomingBearer;
  const mount = url.searchParams.get('mount');
  const from = url.searchParams.get('from');
  if (mount !== null && from !== null) {
    const mounted = yield* tryMountBlob(repository, from, mount, bearer);
    if (mounted !== null) {
      return mounted;
    }
  }

  const digestAlgorithm = url.searchParams.get('digest-algorithm');
  if (digestAlgorithm !== null && !isDigestAlgorithm(digestAlgorithm)) {
    return yield* DockerRegistryError.create(
      400,
      'DIGEST_INVALID',
      `unsupported digest algorithm: ${digestAlgorithm}`,
    );
  }

  // Checked before a session exists: a digest that can never match must not use up one of the
  // credential's active upload slots.
  const digest = url.searchParams.get('digest');
  if (digest !== null && parseDigest(digest) === null) {
    return yield* digestMismatch();
  }

  const sessions = yield* UploadSessions;
  const upload = yield* sessions
    .start(repository, bearer?.credentialId ?? null)
    .pipe(
      Effect.catchTag('UploadTooManySessionsError', () =>
        Effect.fail(
          DockerRegistryError.create(
            429,
            'TOOMANYREQUESTS',
            'too many active blob uploads for credential',
          ),
        ),
      ),
    );
  if (digest !== null) {
    return yield* commitMonolithicUpload(repository, upload, digest);
  }

  const location = `/v2/${repository}/blobs/uploads/${upload.id}`;
  return new Response(null, {
    status: 202,
    headers: dockerHeaders({
      'Docker-Upload-UUID': upload.id,
      Location: location,
      'OCI-Chunk-Min-Length': String(CHUNK_MIN_LENGTH),
      Range: '0-0',
    }),
  });
});

/**
 * The access check a commit runs once the blob is stored, right before it links the blob to the
 * repository. It carries this request's services, since the storage layer knows nothing of
 * authentication.
 */
const authorizePublication = Effect.map(Effect.context<RouteServices>(), (context) =>
  reauthorizeRequest.pipe(Effect.provideContext(context)),
);

/**
 * Appends a chunk to an active blob upload session. The bytes stay temporary until a commit, which
 * checks access again, so this does not.
 */
const handlePatchUpload = Effect.fnUntraced(function* (repository: string, uploadId: string) {
  const request = yield* webRequest;
  const upload = yield* requireUpload(repository, uploadId);
  const { maxBlobBytes: maxSize } = yield* DockerConfig;
  const chunk = yield* readBodyStreamWithinLimit(maxSize);
  if (chunk === null || (chunk.size !== null && upload.byte_offset + chunk.size > maxSize)) {
    return yield* uploadTooLarge();
  }

  if (
    !isExpectedContentRange(request.headers.get('Content-Range'), upload.byte_offset, chunk.size)
  ) {
    return yield* rangeNotSatisfiable(repository, upload);
  }

  const sessions = yield* UploadSessions;
  const size = yield* sessions
    .append(upload, chunk.stream, chunk.size, maxSize, chunk.declaredSize)
    .pipe(
      Effect.catchTags({
        ...uploadLimitHandlers,
        ...uploadConflictHandlers(repository, upload.id),
      }),
    );
  return uploadResponse(repository, upload.id, size);
});

/**
 * Returns the received byte range of an active blob upload session.
 */
const handleUploadStatus = Effect.fnUntraced(function* (repository: string, uploadId: string) {
  const upload = yield* requireUpload(repository, uploadId);
  // The distribution spec answers upload status with 204, unlike the 202
  // returned while an upload is being written.
  return uploadResponse(repository, upload.id, upload.byte_offset, 204);
});

/**
 * Commits an active blob upload by digest, optionally appending a final chunk.
 */
const handleCommitUpload = Effect.fnUntraced(function* (repository: string, uploadId: string) {
  const request = yield* webRequest;
  const upload = yield* requireUpload(repository, uploadId, true);
  const digest = new URL(request.url).searchParams.get('digest');
  if (digest === null) {
    return yield* DockerRegistryError.create(
      400,
      'DIGEST_INVALID',
      'digest query parameter is required',
    );
  }

  const { maxBlobBytes: maxSize } = yield* DockerConfig;
  const finalChunk = yield* readBodyStreamWithinLimit(maxSize);
  if (
    finalChunk === null ||
    (finalChunk.size !== null &&
      (upload.expected_digest === null ? upload.byte_offset : 0) + finalChunk.size > maxSize)
  ) {
    return yield* uploadTooLarge();
  }

  // A closing PUT with data may carry a Content-Range; validate it before any
  // byte is written. A stray range on an empty closing PUT is tolerated.
  const contentRange = request.headers.get('Content-Range');
  if (
    finalChunk.size !== 0 &&
    !isExpectedContentRange(
      contentRange,
      upload.expected_digest === null
        ? upload.byte_offset
        : upload.byte_offset - (upload.commit_final_size ?? 0),
      finalChunk.size,
    )
  ) {
    return yield* rangeNotSatisfiable(repository, upload);
  }

  const sessions = yield* UploadSessions;
  const result = yield* sessions
    .commit(
      upload,
      digest,
      finalChunk.stream,
      finalChunk.size,
      maxSize,
      finalChunk.declaredSize,
      yield* authorizePublication,
    )
    .pipe(
      Effect.catchTags({
        ...uploadCommitHandlers,
        ...uploadConflictHandlers(repository, upload.id),
      }),
    );
  return blobCreatedResponse(repository, result.digest);
});

/**
 * Completes a single-request `POST ...?digest=` upload with the request body.
 *
 * The client never learns the id of this session, so it could neither resume nor cancel it. Any
 * failure therefore ends the session instead of leaving it to count toward the credential's active
 * uploads until it expires.
 */
const commitMonolithicUpload = Effect.fnUntraced(function* (
  repository: string,
  upload: UploadRow,
  digest: string,
) {
  const { maxBlobBytes: maxSize } = yield* DockerConfig;
  const sessions = yield* UploadSessions;
  const result = yield* Effect.gen(function* () {
    const body = yield* readBodyStreamWithinLimit(maxSize);
    if (body === null) {
      return yield* uploadTooLarge();
    }

    return yield* sessions.commit(
      upload,
      digest,
      body.stream,
      body.size,
      maxSize,
      body.declaredSize,
      yield* authorizePublication,
    );
  }).pipe(
    Effect.onError(() => endAbandonedUpload(upload)),
    Effect.catchTags({
      ...uploadCommitHandlers,
      ...uploadConflictHandlers(repository, upload.id),
    }),
  );
  return blobCreatedResponse(repository, result.digest);
});

/**
 * Cancels a session whose only request failed, without replacing that failure. A session the commit
 * already ended is left as it is.
 */
const endAbandonedUpload = Effect.fnUntraced(
  function* (upload: UploadRow) {
    const sessions = yield* UploadSessions;
    yield* sessions.cancel(upload);
  },
  Effect.catchTag('UploadConflictError', () => Effect.void),
  Effect.catchCause((cause) =>
    Effect.logWarning('docker abandoned upload cancellation failed', cause).pipe(
      Effect.annotateLogs({ event: 'docker.upload.abandoned_cancel_failed' }),
    ),
  ),
);

/**
 * Cancels an active blob upload session.
 */
const handleCancelUpload = Effect.fnUntraced(function* (repository: string, uploadId: string) {
  const upload = yield* requireUpload(repository, uploadId);
  const sessions = yield* UploadSessions;
  yield* sessions
    .cancel(upload)
    .pipe(Effect.catchTags(uploadConflictHandlers(repository, upload.id)));
  return new Response(null, {
    status: 204,
    headers: dockerHeaders(),
  });
});

/**
 * Loads an active upload the caller may use, or fails with `BLOB_UPLOAD_UNKNOWN`.
 */
const requireUpload = Effect.fnUntraced(function* (
  repository: string,
  uploadId: string,
  includeCommitted = false,
) {
  const sessions = yield* UploadSessions;
  const upload = yield* sessions.get(repository, uploadId, includeCommitted);
  // A session belongs to the credential that started it. Another credential,
  // even with push access to the repository, gets the same answer as for an
  // unknown id so session ids reveal nothing. Unrestricted admins may manage
  // any session.
  const bearer = yield* authenticateIncomingBearer;
  const isOtherCredentialsSession =
    upload !== null && upload.credential_id !== (bearer?.credentialId ?? null);
  const isRestrictedCaller = bearer === null || bearer.restricted;
  if (isOtherCredentialsSession && isRestrictedCaller) {
    return yield* blobUploadUnknown();
  }

  if (upload === null) {
    return yield* blobUploadUnknown();
  }

  return upload;
});

/**
 * Links a blob already stored in `from` into `repository` when the caller has pull and push access.
 */
const tryMountBlob = Effect.fnUntraced(function* (
  repository: string,
  from: string,
  digest: string,
  bearer: AuthenticatedBearer | null,
) {
  const parsedDigest = parseDigest(digest);
  const sourceRepository = parseRepositoryName(from);
  if (parsedDigest === null || sourceRepository === null || bearer === null) {
    return null;
  }

  if (
    !hasRequiredAccess(bearer.access, sourceRepository, ['pull']) ||
    !hasRequiredAccess(bearer.access, repository, ['push'])
  ) {
    return null;
  }

  const database = yield* Database;
  const storage = yield* ObjectStorage;
  const source = yield* database.d1('dockerRepositoryBlobs.findMountable', (d1) =>
    d1
      .prepare(
        `
          SELECT b.r2_key
          FROM docker_repository_blobs rb
          INNER JOIN docker_blobs b ON b.digest = rb.blob_digest
          WHERE rb.repository_name = ? AND rb.blob_digest = ?
        `,
      )
      .bind(sourceRepository, parsedDigest.value)
      .first<{ r2_key: string }>(),
  );
  // Without its bytes the blob cannot be pulled; a normal upload stores them again.
  if (source === null || (yield* storage.head(source.r2_key)) === null) {
    return null;
  }

  yield* ensureDockerRepository(repository);
  // One statement reads the source link and writes the new one, so a blob that was deleted or
  // collected meanwhile falls back to a normal upload. Mounting an already linked blob restarts its
  // cleanup grace period, as a commit does, so the link is still there for the manifest push that
  // follows.
  const mounted = yield* database.d1('dockerRepositoryBlobs.mount', (d1) =>
    d1
      .prepare(
        `
          INSERT INTO docker_repository_blobs (repository_name, blob_digest, linked_by_credential_id)
          SELECT ?, rb.blob_digest, ?
          FROM docker_repository_blobs rb
          WHERE rb.repository_name = ? AND rb.blob_digest = ?
          ON CONFLICT(repository_name, blob_digest) DO UPDATE SET created_at = unixepoch()
          RETURNING blob_digest
        `,
      )
      .bind(repository, bearer.credentialId, sourceRepository, parsedDigest.value)
      .first<{ blob_digest: string }>(),
  );
  return mounted === null ? null : blobCreatedResponse(repository, parsedDigest.value);
});

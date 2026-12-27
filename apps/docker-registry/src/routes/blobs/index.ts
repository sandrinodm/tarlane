import { Ids } from '@tarlane/crypto';
import { Database } from '@tarlane/db/d1';
import { ObjectStorage } from '@tarlane/storage';
import { clientIpAddress, runInBackground, userAgent } from '@tarlane/workers';
import { Effect } from 'effect';

import type { DockerRoute } from '../../runtime/http.ts';

import { authenticateIncomingBearer } from '../../auth/request-auth.ts';
import { dockerHeaders, matchesDigest } from '../../http/headers.ts';
import { DockerConfig } from '../../runtime/config.ts';
import { DockerRegistryError } from '../../runtime/errors.ts';
import { webRequest } from '../../runtime/request.ts';
import { matchBlobPath } from '../path.ts';

/**
 * One blob row joined to the repository that links it.
 */
type BlobRow = {
  /**
   * Content-addressed blob digest.
   */
  digest: string;

  /**
   * Blob size in bytes.
   */
  size: number;

  /**
   * Stored media type, when known.
   */
  media_type: string | null;

  /**
   * R2 object key holding the blob bytes.
   */
  r2_key: string;
};

/**
 * A byte range of a blob: the first byte's offset and the number of bytes.
 */
type ByteRange = {
  /**
   * Offset of the first byte in the blob.
   */
  offset: number;

  /**
   * Number of bytes in the range.
   */
  length: number;
};

/**
 * Matches a single `bytes=` range header; either end may be omitted.
 */
const BYTE_RANGE_PATTERN = /^bytes=(\d*)-(\d*)$/i;

/**
 * Log message for an audit event that could not be written. The pull and delete still succeed.
 */
const AUDIT_WRITE_FAILED_MESSAGE = 'docker audit log write failed';

/**
 * Docker registry blob read routes.
 */
export const blobRoute: DockerRoute = (method, path) => {
  const match = matchBlobPath(path);
  if (match === null) {
    return null;
  }

  if (method === 'GET' || method === 'HEAD') {
    return readBlob(method, match.repository, match.digest);
  }

  if (method === 'DELETE') {
    return deleteBlob(match.repository, match.digest);
  }

  return null;
};

/**
 * Serves blob metadata for HEAD and streams blob bytes for GET.
 */
const readBlob = Effect.fnUntraced(function* (method: string, repository: string, digest: string) {
  const database = yield* Database;
  const storage = yield* ObjectStorage;
  const row = yield* database.d1('dockerBlobs.findInRepository', (d1) =>
    d1
      .prepare(
        `
          SELECT b.digest, b.size, b.media_type, b.r2_key
          FROM docker_blobs b
          INNER JOIN docker_repository_blobs rb ON rb.blob_digest = b.digest
          WHERE rb.repository_name = ? AND b.digest = ?
        `,
      )
      .bind(repository, digest)
      .first<BlobRow>(),
  );
  if (row === null) {
    return yield* blobUnknown();
  }

  const request = yield* webRequest;
  const unchanged = matchesDigest(request.headers, row.digest);
  if (method === 'HEAD' || unchanged) {
    if ((yield* storage.head(row.r2_key)) === null) {
      return yield* blobUnknown();
    }

    return new Response(null, {
      status: unchanged ? 304 : 200,
      headers: blobResponseHeaders(row, null),
    });
  }

  // A resumed pull needs the same strong validator. Without a Last-Modified
  // date a date-based If-Range also falls back to the full representation.
  const ifRange = request.headers.get('If-Range');
  const range =
    ifRange === null || ifRange === `"${row.digest}"`
      ? parseByteRange(request.headers.get('Range'), row.size)
      : null;
  if (range === 'unsatisfiable') {
    return new Response(null, {
      status: 416,
      headers: dockerHeaders({ 'Content-Range': `bytes */${row.size}` }),
    });
  }

  const headers = blobResponseHeaders(row, range);
  const object = yield* storage.get(row.r2_key, range === null ? undefined : { range });
  if (object === null) {
    return yield* blobUnknown();
  }

  yield* recordBlobPull(repository, row.digest, range);
  return new Response(object.body, { status: range === null ? 200 : 206, headers });
});

/**
 * Builds the headers of a blob read. A range read states the bytes it carries in `Content-Range`.
 */
function blobResponseHeaders(row: BlobRow, range: ByteRange | null): Headers {
  const headers = dockerHeaders({
    'Accept-Ranges': 'bytes',
    ETag: `"${row.digest}"`,
    Vary: 'Authorization',
    'Cache-Control': 'private, no-cache',
    'Content-Length': String(range === null ? row.size : range.length),
    'Docker-Content-Digest': row.digest,
    'Content-Type': row.media_type ?? 'application/octet-stream',
  });
  if (range !== null) {
    headers.set(
      'Content-Range',
      `bytes ${range.offset}-${range.offset + range.length - 1}/${row.size}`,
    );
  }

  return headers;
}

/**
 * Updates the blob's pull bookkeeping and writes the pull audit event for every served blob read,
 * including partial byte-range pulls. Both run in the background so neither slows the pull.
 */
const recordBlobPull = Effect.fnUntraced(function* (
  repository: string,
  digest: string,
  range: ByteRange | null,
) {
  const database = yield* Database;
  yield* runInBackground(
    Effect.gen(function* () {
      yield* database.d1('dockerBlobs.markPulled', (d1) =>
        d1
          .prepare(
            `
              UPDATE docker_blobs
              SET last_pulled_at = unixepoch()
              WHERE digest = ? AND (last_pulled_at IS NULL OR last_pulled_at < unixepoch() - 3600)
            `,
          )
          .bind(digest)
          .run(),
      );
      yield* auditBlobPull(repository, digest, range);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning('docker blob pull bookkeeping failed', cause).pipe(
          Effect.annotateLogs({ event: 'docker.blob.pull_bookkeeping_failed' }),
        ),
      ),
    ),
  );
});

/**
 * Unlinks a blob from a repository when registry deletes are enabled.
 *
 * The shared blob bytes stay in place until garbage collection finds no remaining repository links
 * or manifest references.
 */
const deleteBlob = Effect.fnUntraced(function* (repository: string, digest: string) {
  const { enableDelete } = yield* DockerConfig;
  if (!enableDelete) {
    return yield* DockerRegistryError.create(405, 'UNSUPPORTED', 'blob delete is disabled');
  }

  const database = yield* Database;
  const result = yield* database.d1('dockerRepositoryBlobs.unlink', (d1) =>
    d1
      .prepare('DELETE FROM docker_repository_blobs WHERE repository_name = ? AND blob_digest = ?')
      .bind(repository, digest)
      .run(),
  );
  if (result.meta.changes === 0) {
    return yield* blobUnknown();
  }

  yield* auditBlobDelete(repository, digest);
  return new Response(null, { status: 202, headers: dockerHeaders({ 'Content-Length': '0' }) });
});

/**
 * Parses a single `bytes=` range request against a blob size.
 *
 * Returns null when no usable range was requested, so the full blob is served, and `unsatisfiable`
 * when the range starts past the end of the blob.
 */
function parseByteRange(value: string | null, size: number): ByteRange | 'unsatisfiable' | null {
  const match = value === null ? null : BYTE_RANGE_PATTERN.exec(value.trim());
  if (match === null || (match[1] === '' && match[2] === '')) {
    return null;
  }

  if (match[1] === '') {
    const suffix = Math.min(Number(match[2]), size);
    return suffix === 0 ? 'unsatisfiable' : { offset: size - suffix, length: suffix };
  }

  const start = Number(match[1]);
  const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (start >= size) {
    return 'unsatisfiable';
  }

  return end < start ? null : { offset: start, length: end - start + 1 };
}

/**
 * Failure for blobs missing from the repository or from storage.
 */
function blobUnknown(): DockerRegistryError {
  return DockerRegistryError.create(404, 'BLOB_UNKNOWN', 'blob unknown to registry');
}

/**
 * Writes a best-effort audit event for a blob pull.
 */
const auditBlobPull = Effect.fnUntraced(function* (
  repository: string,
  digest: string,
  range: ByteRange | null,
) {
  const request = yield* webRequest;
  const database = yield* Database;
  const ids = yield* Ids;
  const bearer = yield* authenticateIncomingBearer;
  const auditId = yield* ids.uuid;
  const payload =
    range === null ? { digest } : { digest, range: { offset: range.offset, length: range.length } };
  yield* database
    .d1('auditLogs.insertBlobPull', (d1) =>
      d1
        .prepare(
          `
            INSERT INTO audit_logs (
              id,
              event_type,
              actor_type,
              actor_token_kind,
              actor_token_ref,
              target_type,
              target_id,
              artifact_kind,
              artifact_name,
              artifact_reference,
              ip_address,
              user_agent,
              payload_json
            )
            VALUES (?, 'docker.blob.pull', ?, 'docker', ?, 'docker_blob', ?, 'docker_image', ?, ?, ?, ?, ?)
          `,
        )
        .bind(
          auditId,
          bearer === null ? 'anonymous' : 'token',
          bearer?.credentialId ?? null,
          digest,
          repository,
          digest,
          clientIpAddress(request),
          userAgent(request),
          JSON.stringify(payload),
        )
        .run(),
    )
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(AUDIT_WRITE_FAILED_MESSAGE, cause).pipe(
          Effect.annotateLogs({
            event: 'docker.audit.write_failed',
            auditEventType: 'docker.blob.pull',
            digest,
            repository,
          }),
        ),
      ),
    );
});

/**
 * Writes a best-effort audit event for a blob delete.
 */
const auditBlobDelete = Effect.fnUntraced(function* (repository: string, digest: string) {
  const request = yield* webRequest;
  const database = yield* Database;
  const ids = yield* Ids;
  const bearer = yield* authenticateIncomingBearer;
  const auditId = yield* ids.uuid;
  yield* database
    .d1('auditLogs.insertBlobDelete', (d1) =>
      d1
        .prepare(
          `
            INSERT INTO audit_logs (
              id,
              event_type,
              actor_type,
              actor_token_kind,
              actor_token_ref,
              target_type,
              target_id,
              artifact_kind,
              artifact_name,
              artifact_reference,
              ip_address,
              user_agent,
              payload_json
            )
            VALUES (?, 'docker.blob.delete', ?, 'docker', ?, 'docker_blob', ?, 'docker_image', ?, ?, ?, ?, ?)
          `,
        )
        .bind(
          auditId,
          bearer === null ? 'anonymous' : 'token',
          bearer?.credentialId ?? null,
          digest,
          repository,
          digest,
          clientIpAddress(request),
          userAgent(request),
          JSON.stringify({ digest }),
        )
        .run(),
    )
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(AUDIT_WRITE_FAILED_MESSAGE, cause).pipe(
          Effect.annotateLogs({
            event: 'docker.audit.write_failed',
            auditEventType: 'docker.blob.delete',
            digest,
            repository,
          }),
        ),
      ),
    );
});

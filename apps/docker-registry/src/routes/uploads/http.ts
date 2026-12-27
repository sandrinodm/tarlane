import { Effect } from 'effect';

import type { UploadRow } from '../../storage/uploads/index.ts';

import { dockerHeaders } from '../../http/headers.ts';
import { DockerRegistryError, publicationRetryFailure } from '../../runtime/errors.ts';
import { webRequest } from '../../runtime/request.ts';
import { UploadSessions } from '../../storage/uploads/index.ts';

/**
 * Matches an inclusive `start-end` byte range in a `Content-Range` header.
 */
const CONTENT_RANGE_PATTERN = /^(\d+)-(\d+)$/;

/**
 * Builds the 201 response for a committed or mounted blob.
 */
export function blobCreatedResponse(repository: string, digest: string): Response {
  return new Response(null, {
    status: 201,
    headers: dockerHeaders({
      'Content-Length': '0',
      'Docker-Content-Digest': digest,
      Location: `/v2/${repository}/blobs/${digest}`,
    }),
  });
}

/**
 * Failure for an upload id the registry does not know, or does not show to the caller.
 */
export function blobUploadUnknown(): DockerRegistryError {
  return DockerRegistryError.create(404, 'BLOB_UPLOAD_UNKNOWN', 'blob upload unknown to registry');
}

/**
 * Builds the 416 failure for a Content-Range that does not continue at the current offset, carrying
 * the headers a client needs to resume the upload.
 */
export function rangeNotSatisfiable(repository: string, upload: UploadRow): DockerRegistryError {
  const recovery = uploadResponse(repository, upload.id, upload.byte_offset).headers;
  return DockerRegistryError.create(
    416,
    'BLOB_UPLOAD_INVALID',
    'upload range does not match current offset',
    {
      headers: {
        'Docker-Upload-UUID': recovery.get('Docker-Upload-UUID') ?? upload.id,
        Location: recovery.get('Location') ?? '',
        Range: recovery.get('Range') ?? '0-0',
      },
    },
  );
}

/**
 * Failure for sessions that already hold the maximum number of chunk objects.
 */
function tooManyChunks(): DockerRegistryError {
  return DockerRegistryError.create(
    400,
    'BLOB_UPLOAD_INVALID',
    'upload session has too many chunks; upload with larger chunks',
  );
}

/**
 * Failure for a digest that is not canonical, or that the uploaded bytes do not hash to.
 */
export function digestMismatch(): DockerRegistryError {
  return DockerRegistryError.create(
    400,
    'DIGEST_INVALID',
    'provided digest did not match uploaded content',
  );
}

/**
 * Failure for uploads that exceed the configured maximum blob size.
 */
export function uploadTooLarge(): DockerRegistryError {
  return DockerRegistryError.create(
    413,
    'BLOB_UPLOAD_INVALID',
    'blob upload exceeds configured maximum size',
  );
}

/**
 * Maps storage-level upload limit errors to Docker error responses.
 */
export const uploadLimitHandlers = {
  /**
   * Maps a request past its writer deadline to an invalid upload response.
   */
  UploadWriterExpiredError: () =>
    Effect.fail(
      DockerRegistryError.create(
        400,
        'BLOB_UPLOAD_INVALID',
        'upload request exceeded its writer deadline',
      ),
    ),

  /**
   * Maps an oversized upload to a 413 response.
   */
  UploadTooLargeError: () => Effect.fail(uploadTooLarge()),

  /**
   * Maps a session over its chunk caps to a 400 response.
   */
  UploadTooManyChunksError: () => Effect.fail(tooManyChunks()),

  /**
   * Maps a body whose length differs from its `Content-Range` to a 400 response.
   */
  UploadBodyLengthError: () =>
    Effect.fail(
      DockerRegistryError.create(
        400,
        'BLOB_UPLOAD_INVALID',
        'request body length does not match the Content-Range',
      ),
    ),
};

/**
 * Maps a lost race: an append, commit or cancel that found the session moved on since the request
 * read it. The upload is read again: when it is gone (cancelled, committed or expired meanwhile)
 * the client gets the same 404 as for any unknown upload, otherwise the 416 with the current offset
 * that tells it where to resume (OCI distribution spec: out-of-order chunks answer 416).
 */
export function uploadConflictHandlers(repository: string, uploadId: string) {
  return {
    /**
     * Answers a request that lost a race with another request.
     */
    UploadConflictError: () =>
      Effect.gen(function* () {
        const sessions = yield* UploadSessions;
        const current = yield* sessions.get(repository, uploadId);
        if (current === null) {
          return yield* blobUploadUnknown();
        }

        return yield* rangeNotSatisfiable(repository, current);
      }),
  };
}

/**
 * Maps storage-level upload limit errors and digest verification failures of a commit to Docker
 * error responses.
 */
export const uploadCommitHandlers = {
  ...uploadLimitHandlers,

  /**
   * Maps a digest that is not canonical to the same 400 as a mismatch.
   */
  BlobDigestInvalid: () => Effect.fail(digestMismatch()),

  /**
   * Maps bytes that do not match the requested digest to a 400 response.
   */
  BlobDigestMismatch: () => Effect.fail(digestMismatch()),

  /**
   * Maps a commit the scheduled cleanup won to a retryable 503.
   */
  ObjectIntentLost: () => Effect.fail(publicationRetryFailure()),
};

/**
 * Reads the request body stream and declared length if within the configured limit.
 */
export const readBodyStreamWithinLimit = Effect.fnUntraced(function* (limit: number) {
  const request = yield* webRequest;
  const contentLength = request.headers.get('Content-Length');
  const rangeSize = contentRangeSize(request.headers.get('Content-Range'));
  const length = contentLength === null ? null : Number(contentLength);
  const expected = length ?? rangeSize;
  if (expected !== null && isUnusableLength(expected, limit)) {
    return null;
  }

  if (request.body === null) {
    return { stream: emptyStream(), size: 0, declaredSize: null };
  }

  // Bodies without a `Content-Length` are streamed into bounded chunk objects;
  // the storage layer enforces the limit while reading. A length only implied
  // by `Content-Range` is checked against the bytes that actually arrive
  // instead of being trusted as a fixed length.
  return { stream: request.body, size: length, declaredSize: length === null ? rangeSize : null };
});

/**
 * Checks whether a `Content-Range` header continues at `offset` and matches `size` when known.
 */
export function isExpectedContentRange(
  value: string | null,
  offset: number,
  size: number | null,
): boolean {
  if (value === null) {
    return true;
  }

  const match = CONTENT_RANGE_PATTERN.exec(value.trim());
  if (match === null) {
    return false;
  }

  const start = Number(match[1]);
  const end = Number(match[2]);
  return (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    end >= start &&
    start === offset &&
    (size === null || end - start + 1 === size)
  );
}

/**
 * Builds the 202 or 204 progress response for an active upload session.
 */
export function uploadResponse(
  repository: string,
  uploadId: string,
  size: number,
  status = 202,
): Response {
  return new Response(null, {
    status,
    headers: dockerHeaders({
      'Docker-Upload-UUID': uploadId,
      Location: `/v2/${repository}/blobs/uploads/${uploadId}`,
      Range: size > 0 ? `0-${size - 1}` : '0-0',
    }),
  });
}

/**
 * Whether a declared body length cannot be a valid upload: not a finite number, negative, or above
 * the configured limit.
 */
function isUnusableLength(length: number, limit: number): boolean {
  return !Number.isFinite(length) || length < 0 || length > limit;
}

/**
 * Computes the byte count declared by a `Content-Range` header, or null when absent or malformed.
 */
function contentRangeSize(value: string | null): number | null {
  if (value === null) {
    return null;
  }

  const match = CONTENT_RANGE_PATTERN.exec(value.trim());
  if (match === null) {
    return null;
  }

  const start = Number(match[1]);
  const end = Number(match[2]);
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start
    ? end - start + 1
    : null;
}

/**
 * Returns an immediately closed readable byte stream for requests with no body.
 */
function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    /**
     * Closes the stream immediately without enqueuing bytes.
     */
    start(controller) {
      controller.close();
    },
  });
}

import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Durable Docker blob upload sessions.
 */
export const dockerUploads = table(
  'docker_uploads',
  {
    /**
     * Docker upload UUID exposed in upload URLs.
     */
    id: Schema.String,

    /**
     * Repository receiving the upload.
     */
    repositoryName: Schema.String,

    /**
     * Credential that started the upload.
     */
    credentialId: Schema.NullOr(Schema.String),

    /**
     * Upload lifecycle status.
     */
    status: Schema.Literals(['started', 'receiving', 'committed', 'cancelled', 'failed']),

    /**
     * R2 object key for temporary upload bytes.
     */
    r2Key: Schema.String,

    /**
     * R2 multipart upload id, when the upload is using multipart storage.
     */
    r2MultipartUploadId: Schema.NullOr(Schema.String),

    /**
     * JSON array of R2 uploaded part metadata required to complete the multipart upload.
     */
    r2PartsJson: Schema.String,

    /**
     * JSON array of logical upload chunks used to resume range checks and cleanup helper objects.
     */
    r2ChunksJson: Schema.String,

    /**
     * Hash of the persisted upload state returned in upload locations for stale-state checks.
     */
    stateHash: Schema.NullOr(Schema.String),

    /**
     * Number of bytes durably received so far.
     */
    byteOffset: Schema.Int,

    /**
     * Minimum chunk size advertised to OCI clients, in bytes.
     */
    minimumChunkBytes: Schema.NullOr(Schema.Int),

    /**
     * Maximum chunk size advertised to OCI clients, in bytes.
     */
    maximumChunkBytes: Schema.NullOr(Schema.Int),

    /**
     * Final digest requested at commit time.
     */
    expectedDigest: Schema.NullOr(Schema.String),

    /**
     * Length in bytes of the final PUT, freezing the recorded chunks for publication retries.
     */
    commitFinalSize: Schema.NullOr(Schema.Int),

    /**
     * Blob created after successful commit.
     */
    committedBlobDigest: Schema.NullOr(Schema.String),

    /**
     * Machine-readable failure code.
     */
    errorCode: Schema.NullOr(Schema.String),

    /**
     * Human-readable failure message.
     */
    errorMessage: Schema.NullOr(Schema.String),

    /**
     * 1 while the session's temporary R2 objects still have to be deleted.
     */
    cleanupPending: Schema.Int,

    /**
     * Monotonic version of registered cleanup work; sweepers clear only their version.
     */
    cleanupGeneration: Schema.Int,

    /**
     * Unix timestamp after which the upload can be garbage-collected.
     */
    expiresAt: Schema.Int,

    /**
     * Unix timestamp for upload creation.
     */
    createdAt: Schema.Int,

    /**
     * Unix timestamp for the latest upload state change.
     */
    updatedAt: Schema.Int,
  },
  [
    'status',
    'r2PartsJson',
    'r2ChunksJson',
    'byteOffset',
    'cleanupPending',
    'cleanupGeneration',
    'createdAt',
    'updatedAt',
  ],
);

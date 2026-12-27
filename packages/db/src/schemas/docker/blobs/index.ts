import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Content-addressed Docker/OCI blobs stored in R2.
 */
export const dockerBlobs = table(
  'docker_blobs',
  {
    /**
     * Canonical digest: `sha256:<64 hex>` or `sha512:<128 hex>`.
     */
    digest: Schema.String,

    /**
     * Blob byte size.
     */
    size: Schema.Int,

    /**
     * Optional blob media type observed from a manifest descriptor.
     */
    mediaType: Schema.NullOr(Schema.String),

    /**
     * R2 object key for blob bytes.
     */
    r2Key: Schema.String,

    /**
     * R2 entity tag observed when the blob was committed.
     */
    r2Etag: Schema.NullOr(Schema.String),

    /**
     * R2 version identifier when available.
     */
    r2Version: Schema.NullOr(Schema.String),

    /**
     * Unix timestamp for blob commit.
     */
    createdAt: Schema.Int,

    /**
     * Unix timestamp for the most recent successful blob pull.
     */
    lastPulledAt: Schema.NullOr(Schema.Int),
  },
  ['createdAt'],
);

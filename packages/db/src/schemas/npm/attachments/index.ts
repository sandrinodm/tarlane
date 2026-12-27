import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Binary and auxiliary package artifacts stored in R2.
 *
 * The registry keeps artifact metadata in D1 while object bytes live in R2 so metadata reads remain
 * fast and tarball delivery can stream from object storage.
 */
export const attachments = table(
  'npm_attachments',
  {
    /**
     * Stable attachment identifier.
     *
     * This can be used by audit events and background jobs without depending on the R2 key format.
     */
    id: Schema.String,

    /**
     * Package owning the attachment.
     *
     * Together with `version`, this points to the version whose publish created the artifact.
     */
    packageName: Schema.String,

    /**
     * Version owning the attachment.
     *
     * Tarballs, provenance, and signature objects are all version-scoped.
     */
    version: Schema.String,

    /**
     * Attachment category.
     *
     * The registry stores tarballs, provenance, signatures, and other npm ecosystem artifacts under
     * explicit categories.
     */
    kind: Schema.Literals(['tarball', 'provenance', 'signature', 'other']),

    /**
     * Npm attachment filename or logical name.
     *
     * The unique `(package, version, attachmentName)` constraint prevents two objects from claiming
     * the same registry-facing attachment name.
     */
    attachmentName: Schema.String,

    /**
     * MIME type stored with the R2 object metadata.
     *
     * Tarballs typically use `application/octet-stream`, but signatures and provenance files may
     * use more specific types.
     */
    contentType: Schema.String,

    /**
     * R2 object key containing the attachment bytes.
     *
     * This key is unique so one object cannot accidentally be attached to multiple package
     * versions.
     */
    r2Key: Schema.String,

    /**
     * Byte length of the stored object.
     *
     * The non-negative check catches corrupted metadata before download routes expose bad content
     * headers.
     */
    length: Schema.Int,

    /**
     * SHA-1 hex digest used by legacy npm tarball metadata.
     *
     * Npm still exposes SHA-1 shasums, so the registry stores it alongside the stronger integrity
     * value.
     */
    sha1: Schema.NullOr(Schema.String),

    /**
     * Subresource Integrity string for the artifact SHA-512 digest.
     *
     * Modern npm clients prefer this value for tarball integrity checks.
     */
    sha512Integrity: Schema.NullOr(Schema.String),

    /**
     * R2 entity tag observed when the object was written.
     *
     * This can support conditional requests, diagnostics, and object-store consistency checks.
     */
    r2Etag: Schema.NullOr(Schema.String),

    /**
     * R2 version identifier when object versioning is available.
     *
     * Keeping this nullable avoids requiring versioning while preserving object metadata for
     * rollback or audit workflows.
     */
    r2Version: Schema.NullOr(Schema.String),

    /**
     * Unix timestamp for when the attachment metadata was created.
     *
     * This records registry ingestion time rather than the R2 object timestamp.
     */
    createdAt: Schema.Int,
  },
  ['contentType', 'createdAt'],
);

import { Schema } from 'effect';

/**
 * A tarball expands past the decompression budget.
 */
export class TarballTooLarge extends Schema.TaggedError<TarballTooLarge>()('TarballTooLarge', {
  /**
   * Budget that was exceeded, in bytes.
   */
  maxBytes: Schema.Int,

  /**
   * Client-visible text: `unpacked tarball exceeds maximum size of <maxBytes> bytes`.
   */
  message: Schema.String,
}) {}

/**
 * The bytes are not a readable gzip stream, or a strict reader rejected the archive.
 */
export class TarballCorrupt extends Schema.TaggedError<TarballCorrupt>()('TarballCorrupt', {
  /**
   * Error raised by the decompression stream or the archive check.
   */
  cause: Schema.Defect(),
}) {}

/**
 * A tarball that must be read completely has more entries than allowed.
 */
export class TarballTooManyEntries extends Schema.TaggedError<TarballTooManyEntries>()(
  'TarballTooManyEntries',
  {
    /**
     * Number of entries allowed.
     */
    maxEntries: Schema.Int,

    /**
     * Client-visible text: `package tarball has more than <maxEntries> entries`.
     */
    message: Schema.String,
  },
) {}

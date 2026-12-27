import { Schema } from 'effect';

/**
 * Files and directories of a published version.
 */
export const FileListResponse = Schema.Struct({
  /**
   * Package name whose tarball contents are listed.
   */
  name: Schema.String,

  /**
   * Resolved package version string.
   */
  version: Schema.String,

  /**
   * File and directory entries extracted from the version tarball.
   */
  files: Schema.Array(
    Schema.Struct({
      /**
       * Relative path of the entry inside the package tarball.
       */
      path: Schema.String,

      /**
       * Entry kind such as `file` or `directory`.
       */
      type: Schema.String,

      /**
       * Uncompressed entry size in bytes.
       */
      size: Schema.Finite,

      /**
       * POSIX file mode bits recorded in the tarball header.
       */
      mode: Schema.Finite,
    }),
  ),
}).annotate({ identifier: 'FileListResponse' });

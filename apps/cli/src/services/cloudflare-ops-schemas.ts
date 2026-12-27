import { Schema } from 'effect';

/**
 * Schema for Cloudflare D1 Time Travel bookmark response.
 */
export const D1BookmarkResponseSchema = Schema.Struct({
  /**
   * Cloudflare API success indicator.
   */
  success: Schema.Boolean,

  /**
   * Bookmark result payload.
   */
  result: Schema.optional(
    Schema.Struct({
      /**
       * Opaque Time Travel bookmark string.
       */
      bookmark: Schema.String,
    }),
  ),
});

/**
 * Schema for Cloudflare D1 export polling response.
 */
export const D1ExportResponseSchema = Schema.Struct({
  /**
   * Cloudflare API success indicator.
   */
  success: Schema.Boolean,

  /**
   * Export status payload.
   */
  result: Schema.optional(
    Schema.Struct({
      /**
       * Export job status (`active`, `complete`, `error`).
       */
      status: Schema.String,

      /**
       * Next polling bookmark.
       */
      at_bookmark: Schema.optional(Schema.NullOr(Schema.String)),

      /**
       * Error description if `status === "error"`.
       */
      error: Schema.optional(Schema.NullOr(Schema.String)),

      /**
       * Download details when `status === "complete"`.
       */
      result: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            /**
             * Suggested export filename.
             */
            filename: Schema.String,

            /**
             * Temporary signed download URL.
             */
            signed_url: Schema.String,
          }),
        ),
      ),
    }),
  ),
});

/**
 * Schema for Cloudflare Worker deployments listing response.
 */
export const WorkerDeploymentsResponseSchema = Schema.Struct({
  /**
   * Cloudflare API success indicator.
   */
  success: Schema.Boolean,

  /**
   * Deployments container.
   */
  result: Schema.optional(
    Schema.Struct({
      /**
       * Ordered deployments list (newest first).
       */
      deployments: Schema.Array(
        Schema.Struct({
          /**
           * Deployment versions serving traffic.
           */
          versions: Schema.Array(
            Schema.Struct({
              /**
               * Worker version UUID.
               */
              version_id: Schema.String,

              /**
               * Traffic percentage assigned to this version.
               */
              percentage: Schema.optional(Schema.Number),
            }),
          ),
        }),
      ),
    }),
  ),
});

/**
 * Schema for Cloudflare R2 object listing response.
 */
export const R2ObjectsResponseSchema = Schema.Struct({
  /**
   * Cloudflare API success indicator.
   */
  success: Schema.Boolean,

  /**
   * Object entries in this page.
   */
  result: Schema.optional(
    Schema.Array(
      Schema.Struct({
        /**
         * Object key.
         */
        key: Schema.String,

        /**
         * Size in bytes.
         */
        size: Schema.Number,

        /**
         * Optional ETag.
         */
        etag: Schema.optional(Schema.String),

        /**
         * Optional last-modified timestamp.
         */
        last_modified: Schema.optional(Schema.String),
      }),
    ),
  ),

  /**
   * Pagination cursor info.
   */
  result_info: Schema.optional(
    Schema.Struct({
      /**
       * Next page cursor when truncated.
       */
      cursor: Schema.optional(Schema.NullOr(Schema.String)),

      /**
       * Whether more objects remain.
       */
      is_truncated: Schema.optional(Schema.Boolean),
    }),
  ),
});

/**
 * Schema for one Worker binding entry returned by Cloudflare's Worker settings endpoint.
 */
const WorkerSettingBindingSchema = Schema.Struct({
  /**
   * Binding variable name (for example `DB`, `BUCKET`, `SESSION_SECRET`).
   */
  name: Schema.String,

  /**
   * Cloudflare binding type (for example `d1`, `r2_bucket`, `analytics_engine`, `secret_text`).
   */
  type: Schema.String,

  /**
   * D1 database UUID returned on `type: "d1"` bindings.
   */
  id: Schema.optional(Schema.String),

  /**
   * Alternate D1 database UUID field returned by some API responses.
   */
  database_id: Schema.optional(Schema.String),

  /**
   * R2 bucket name returned on `type: "r2_bucket"` bindings.
   */
  bucket_name: Schema.optional(Schema.String),

  /**
   * Analytics Engine dataset name returned on `type: "analytics_engine"` bindings.
   */
  dataset: Schema.optional(Schema.String),
});

/**
 * Validated Worker binding entry type.
 */
export type WorkerSettingBinding = typeof WorkerSettingBindingSchema.Type;

/**
 * Schema for Cloudflare Worker script settings response (`GET /workers/scripts/:name/settings`).
 */
export const WorkerSettingsResponseSchema = Schema.Struct({
  /**
   * Cloudflare API success indicator.
   */
  success: Schema.Boolean,

  /**
   * Worker script settings payload.
   */
  result: Schema.optional(
    Schema.Struct({
      /**
       * Active bindings configured on the deployed Worker.
       */
      bindings: Schema.optional(Schema.Array(WorkerSettingBindingSchema)),
    }),
  ),
});

/**
 * Schema for Cloudflare D1 query API response reading `__alchemy_migrations`.
 */
export const D1QueryMigrationsResponseSchema = Schema.Struct({
  /**
   * Cloudflare API success indicator.
   */
  success: Schema.Boolean,

  /**
   * Query statement result array returned by D1.
   */
  result: Schema.optional(
    Schema.Array(
      Schema.Struct({
        /**
         * Statement execution success flag.
         */
        success: Schema.optional(Schema.Boolean),

        /**
         * Rows returned by the `SELECT name, hash FROM __alchemy_migrations ORDER BY id` query.
         */
        results: Schema.optional(
          Schema.Array(
            Schema.Struct({
              /**
               * Applied SQL migration filename (with `.sql` suffix).
               */
              name: Schema.String,

              /**
               * Lowercase hex SHA-256 hash of raw SQL text recorded by Alchemy.
               */
              hash: Schema.String,
            }),
          ),
        ),
      }),
    ),
  ),
});

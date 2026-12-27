import { Schema } from 'effect';

/**
 * Total downloads of a package over a period.
 */
export const DownloadsPointResponse = Schema.Struct({
  /**
   * Aggregate download count across the queried period.
   */
  downloads: Schema.Finite,

  /**
   * Inclusive start date of the period in `YYYY-MM-DD` format.
   */
  start: Schema.String,

  /**
   * Inclusive end date of the period in `YYYY-MM-DD` format.
   */
  end: Schema.String,

  /**
   * Package name the download total belongs to.
   */
  package: Schema.String,
}).annotate({ identifier: 'DownloadsPointResponse' });

/**
 * Daily downloads of a package over a period.
 */
export const DownloadsRangeResponse = Schema.Struct({
  /**
   * Inclusive start date of the range in `YYYY-MM-DD` format.
   */
  start: Schema.String,

  /**
   * Inclusive end date of the range in `YYYY-MM-DD` format.
   */
  end: Schema.String,

  /**
   * Package name the daily download series belongs to.
   */
  package: Schema.String,

  /**
   * Ordered daily download counts within the queried range.
   */
  downloads: Schema.Array(
    Schema.Struct({
      /**
       * Calendar date in `YYYY-MM-DD` format.
       */
      day: Schema.String,

      /**
       * Number of downloads recorded on that day.
       */
      downloads: Schema.Finite,
    }),
  ),
}).annotate({ identifier: 'DownloadsRangeResponse' });

/**
 * Bulk download query result keyed by package name; unreadable names map to null.
 */
export const DownloadsBulkResponse = Schema.Record(
  Schema.String,
  Schema.NullOr(Schema.Union([DownloadsPointResponse, DownloadsRangeResponse])),
).annotate({ identifier: 'DownloadsBulkResponse' });

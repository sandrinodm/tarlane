import { Schema } from 'effect';

/**
 * Response of staging a version.
 */
export const StageCreatedResponse = Schema.Struct({
  /**
   * Confirmation message describing the staged publish outcome.
   */
  message: Schema.String,

  /**
   * Unique identifier assigned to the staged version record.
   */
  stageId: Schema.String,
}).annotate({ identifier: 'StageCreatedResponse' });

/**
 * Response of approving a staged version.
 */
export const StageApprovedResponse = Schema.Struct({
  /**
   * Confirmation message stating the staged version was approved and published.
   */
  message: Schema.String,
}).annotate({
  identifier: 'StageApprovedResponse',
});

/**
 * One staged version.
 */
export const StagedVersionResponse = Schema.Record(Schema.String, Schema.Unknown).annotate({
  identifier: 'StagedVersionResponse',
});

/**
 * Page of staged versions, newest first.
 */
export const StagedListResponse = Schema.Struct({
  /**
   * Staged version summaries on the requested page.
   */
  items: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),

  /**
   * Zero-based page index returned.
   */
  page: Schema.Finite,

  /**
   * Maximum number of items requested per page.
   */
  perPage: Schema.Finite,

  /**
   * Total count of matching staged versions across all pages.
   */
  total: Schema.Finite,
}).annotate({ identifier: 'StagedListResponse' });

/**
 * Whether a version is published, being published, staged or deleted.
 */
export const VersionStatusResponse = Schema.Struct({
  /**
   * Package name queried for version status.
   */
  packageName: Schema.String,

  /**
   * Version string queried for status.
   */
  version: Schema.String,

  /**
   * Lifecycle state of the package version.
   */
  status: Schema.String,
}).annotate({ identifier: 'VersionStatusResponse' });

/**
 * Summary counters returned by publish-attempt cleanup.
 */
export type MaintenanceResult = {
  /**
   * Whether this result came from a dry run.
   */
  dryRun: boolean;

  /**
   * Minimum stale age used for this cleanup result.
   */
  olderThanSeconds: number;

  /**
   * Maximum number of stale attempts used for this cleanup result.
   */
  limit: number;

  /**
   * Number of stale publish attempts scanned.
   */
  scanned: number;

  /**
   * Number of publish attempts marked failed.
   */
  attemptsUpdated: number;

  /**
   * Number of R2 objects deleted.
   */
  r2Deleted: number;

  /**
   * Number of R2 objects kept because an active attachment still references them or the delete
   * failed.
   */
  r2Skipped: number;
};

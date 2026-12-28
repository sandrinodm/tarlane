/**
 * Registry-wide package inventory counters displayed above the package list.
 */
export type PackageMetricsSummary = {
  /**
   * Total package rows in the registry.
   */
  packageCount: number;

  /**
   * Total package version rows in the registry.
   */
  versionCount: number;

  /**
   * Total bytes tracked for stored package attachments.
   */
  storageBytes: number;
};

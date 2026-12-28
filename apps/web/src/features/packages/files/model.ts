import type { DailyDownloads } from '@tarlane/npm';

/**
 * One entry in a version's file listing.
 */
export type PackageFileEntry = {
  /**
   * Path relative to the package root.
   */
  path: string;

  /**
   * Entry kind.
   */
  type: 'file' | 'directory';

  /**
   * Size in bytes.
   */
  size: number;
};

/**
 * One file's contents for the dashboard viewer.
 */
export type PackageFileContent = {
  /**
   * Path relative to the package root.
   */
  path: string;

  /**
   * Size in bytes.
   */
  size: number;

  /**
   * UTF-8 text, or null for binary files.
   */
  text: string | null;

  /**
   * Whether the text was cut at the viewer limit.
   */
  truncated: boolean;
};

/**
 * Download counts shown on the package page.
 */
export type PackageDownloads =
  | { configured: false }
  | {
      configured: true;
      available: boolean;
      lastWeek: number;
      lastMonth: number;
      days: Array<DailyDownloads>;
    };

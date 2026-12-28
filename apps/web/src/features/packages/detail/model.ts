import type { PackageOperation } from '@/features/registry/model.ts';
import type { PackageAccessRole } from '@/server/services/publish-grants.service.ts';
import type { ManifestSummary } from '@tarlane/npm';

/**
 * Package detail data displayed by the dashboard Package tab.
 */
export type PackageDetail = {
  /**
   * Exact npm package name.
   */
  name: string;

  /**
   * Package visibility mode.
   */
  visibility: 'public' | 'private';

  /**
   * Version currently assigned as latest.
   */
  latestVersion: string | null;

  /**
   * Effective role of the signed-in user on this package: `admin`, `owner`, `maintainer`, or null.
   */
  viewerRole: PackageAccessRole;

  /**
   * Opaque package metadata revision.
   */
  metadataRev: string;

  /**
   * Dist-tag map for the package.
   */
  distTags: Record<string, string>;

  /**
   * Operational view of this package (organization, one page of versions, tags), loaded by name so
   * it does not depend on the bounded registry overview.
   */
  operation: PackageOperation;

  /**
   * Cursor of the next page of versions, or null when no older version follows.
   */
  olderVersions: { version: string; createdAt: number } | null;

  /**
   * Latest active version overview, when available.
   */
  latest: null | {
    version: string;
    status: string;
    activatedAt: number | null;
    description: string | null;
    keywords: Array<string>;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
    peerDependencies: Record<string, string>;
    optionalDependencies: Record<string, string>;
    license: string | null;
    gitHead: string | null;
    manifestSummary: ManifestSummary;
    readme: {
      content: string | null;
      filename: string | null;
      source: 'version' | 'legacy-package' | 'missing';
    };
  };
};

/**
 * Organization lifecycle states supported by dashboard management.
 */
export type OrganizationStatus = 'active' | 'archived';

/**
 * Organization row with package inventory aggregates.
 */
export type OrganizationSummary = {
  /**
   * Internal organization id.
   */
  id: string;

  /**
   * Organization slug without the npm scope prefix.
   */
  slug: string;

  /**
   * Npm scope owned by the organization.
   */
  scope: string;

  /**
   * Human-readable organization label.
   */
  displayName: string;

  /**
   * Optional dashboard description for the organization.
   */
  description: string | null;

  /**
   * Current lifecycle state for publish permissions.
   */
  status: OrganizationStatus;

  /**
   * Number of packages owned by the organization.
   */
  packageCount: number;

  /**
   * Latest package update timestamp for owned packages.
   */
  latestPackageUpdatedAt: number | null;

  /**
   * Unix timestamp for when the organization was created.
   */
  createdAt: number;

  /**
   * Unix timestamp for when the organization was last updated.
   */
  updatedAt: number;
};

/**
 * Package row shown on an organization detail view.
 */
type OrganizationPackageSummary = {
  /**
   * Exact npm package name.
   */
  name: string;

  /**
   * Optional npm scope attached to the package.
   */
  scope: string | null;

  /**
   * Package visibility mode.
   */
  visibility: 'public' | 'private';

  /**
   * Optional package description.
   */
  description: string | null;

  /**
   * Version currently assigned to latest.
   */
  latestVersion: string | null;

  /**
   * Unix timestamp for the latest package metadata update.
   */
  updatedAt: number;
};

/**
 * Dashboard counters for organization management.
 */
type OrganizationMetrics = {
  /**
   * Total number of managed organizations.
   */
  organizationCount: number;

  /**
   * Number of organizations that can receive new publishes.
   */
  activeOrganizationCount: number;

  /**
   * Number of packages attached to managed organizations.
   */
  organizationPackageCount: number;

  /**
   * Number of scoped packages without organization ownership.
   */
  unownedPackageCount: number;
};

/**
 * Overview snapshot for the organization management dashboard.
 */
export type OrganizationManagementSnapshot = {
  /**
   * Registry-wide organization management counters.
   */
  metrics: OrganizationMetrics;

  /**
   * Organization rows shown in the management table.
   */
  organizations: Array<OrganizationSummary>;
};

/**
 * Detail snapshot for a single npm organization scope.
 */
export type OrganizationDetailSnapshot = {
  /**
   * Selected organization summary and package counts.
   */
  organization: OrganizationSummary;

  /**
   * Packages currently owned by the organization.
   */
  packages: Array<OrganizationPackageSummary>;

  /**
   * Npm command snippets for publishing through this organization scope.
   */
  commands: {
    /**
     * Command that configures npm to use the local registry for this scope.
     */
    registryConfig: string;

    /**
     * Command that initializes a package under this organization scope.
     */
    init: string;

    /**
     * Command that publishes a public scoped package.
     */
    publishPublic: string;
  };
};

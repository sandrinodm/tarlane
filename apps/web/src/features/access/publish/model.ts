import type { PackageRole } from '@tarlane/db';

/**
 * One publish grant with the member and target it connects.
 */
export type PublishGrant = {
  /**
   * Stable grant identifier.
   */
  id: string;

  /**
   * Member receiving publish access.
   */
  userId: string;

  /**
   * Email address of the member.
   */
  userEmail: string;

  /**
   * Display name of the member, when set.
   */
  userDisplayName: string | null;

  /**
   * Dashboard role of the member.
   */
  userRole: 'admin' | 'member';

  /**
   * Package covered by a direct package grant; null for organization grants.
   */
  packageName: string | null;

  /**
   * Organization covered by an organization grant; null for package grants.
   */
  organizationId: string | null;

  /**
   * Npm scope of the covered organization; null for package grants.
   */
  organizationScope: string | null;

  /**
   * Display name of the covered organization; null for package grants.
   */
  organizationName: string | null;

  /**
   * Role the member holds on the covered packages.
   */
  role: PackageRole;

  /**
   * Unix timestamp for when the grant was created.
   */
  createdAt: number;
};

/**
 * Publish access held by the signed-in user, for token forms.
 */
export type MyPublishGrants = {
  /**
   * Packages covered by direct package grants.
   */
  packages: Array<string>;

  /**
   * Organizations covered by organization grants.
   */
  organizations: Array<{
    /**
     * Organization identifier.
     */
    id: string;

    /**
     * Npm scope of the organization.
     */
    scope: string;

    /**
     * Display name of the organization.
     */
    displayName: string;
  }>;

  /**
   * Existing packages covered by either kind of grant, sorted by name.
   */
  coveredPackages: Array<string>;
};

/**
 * Result of creating a publish grant.
 */
export type CreatePublishGrantResult = {
  /**
   * Identifier of the new or already existing grant.
   */
  id: string;

  /**
   * False when the member already held this grant.
   */
  created: boolean;
};

/**
 * What the signed-in user may change in the access list of a package or organization.
 */
export type PublishAccessPermissions = {
  /**
   * Whether the user can add, change, and remove grants on the target itself.
   */
  canManageGrants: boolean;

  /**
   * Whether the user can change organization-level grants that apply to the target.
   */
  canManageOrganizationGrants: boolean;
};

/**
 * Member who can still receive a grant on a target.
 */
export type PublishGrantCandidate = {
  /**
   * Dashboard user identifier.
   */
  id: string;

  /**
   * Email address of the member.
   */
  email: string;

  /**
   * Display name of the member, when set.
   */
  displayName: string | null;
};

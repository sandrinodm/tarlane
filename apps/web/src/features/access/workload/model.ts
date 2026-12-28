import type { WorkloadOrigin, WorkloadProvider } from '@tarlane/db';

/**
 * Enabled workload that can still receive a grant on a target.
 */
export type WorkloadCandidate = {
  /**
   * Workload identifier.
   */
  id: string;

  /**
   * Display name.
   */
  name: string;

  /**
   * OIDC provider of the workload.
   */
  provider: WorkloadProvider;

  /**
   * Short identity such as `acme/widget` or `team-slug/project`.
   */
  identityLabel: string;

  /**
   * How the workload was created.
   */
  origin: WorkloadOrigin;

  /**
   * Whether the workload may receive publish grants (false for Vercel).
   */
  supportsPublish: boolean;
};

/**
 * Package or organization a workload can be granted access to.
 */
export type WorkloadGrantTargetOption = {
  /**
   * `package` for one package, `organization` for every package in a scope.
   */
  kind: 'package' | 'organization';

  /**
   * Package name or organization identifier, as `createWorkloadGrant` expects it.
   */
  value: string;

  /**
   * Package name or organization scope shown to the user.
   */
  label: string;
};

/**
 * Result of creating a workload grant.
 */
export type CreateWorkloadGrantResult = {
  /**
   * Identifier of the new or already existing grant.
   */
  id: string;

  /**
   * False when the workload already held this exact grant.
   */
  created: boolean;
};

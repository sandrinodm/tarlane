import type { WorkloadGrant } from '@/server/services/workloads.service.ts';
import type { OidcSessionKind, WorkloadOrigin, WorkloadProvider } from '@tarlane/db';

/**
 * JSON value stored in workload claim selectors.
 */
type WorkloadClaimValue =
  | string
  | number
  | boolean
  | null
  | Array<WorkloadClaimValue>
  | { [key: string]: WorkloadClaimValue };

/**
 * Canonical provider claim selectors of a workload.
 */
export type WorkloadClaims = { [key: string]: WorkloadClaimValue };

/**
 * One workload as listed in Administration › Workloads.
 */
export type WorkloadSummary = {
  /**
   * Stable workload identifier (`wl_…`).
   */
  id: string;

  /**
   * Display name; not unique.
   */
  name: string;

  /**
   * Optional description.
   */
  description: string | null;

  /**
   * OIDC provider of the workload.
   */
  provider: WorkloadProvider;

  /**
   * Display-only owner label: GitHub owner, GitLab namespace, CircleCI owner, or Vercel team slug.
   */
  subjectOwnerLabel: string | null;

  /**
   * Display-only subject label: repository, project, or Vercel project name.
   */
  subjectLabel: string | null;

  /**
   * Immutable owner id the workload is pinned to.
   */
  subjectOwnerId: string;

  /**
   * Immutable subject id the workload is pinned to.
   */
  subjectId: string;

  /**
   * Canonical provider claim selectors (npm trust shape for GitHub, GitLab, CircleCI).
   */
  claims: WorkloadClaims;

  /**
   * Whether the workload can exchange tokens.
   */
  enabled: boolean;

  /**
   * How the workload was created: dashboard, `npm trust`, or the trusted publisher migration.
   */
  origin: WorkloadOrigin;

  /**
   * Lifetime of read-only install tokens in seconds.
   */
  readTokenTtlSeconds: number;

  /**
   * OIDC audience captured when the workload was created.
   */
  audience: string;

  /**
   * Whether the audience equals the registry's current `OIDC_AUDIENCE`. Stale workloads never
   * match.
   */
  audienceIsCurrent: boolean;

  /**
   * Number of package grants.
   */
  packageGrantCount: number;

  /**
   * Number of organization grants.
   */
  organizationGrantCount: number;

  /**
   * Number of grants with publish permission (the rest are read grants).
   */
  publishGrantCount: number;

  /**
   * Unix timestamp of the most recent successful token exchange, or null.
   */
  lastExchangedAt: number | null;

  /**
   * Unix timestamp for when the workload was created.
   */
  createdAt: number;

  /**
   * Unix timestamp for the most recent workload change.
   */
  updatedAt: number;

  /**
   * Email of the administrator who created the workload, when known.
   */
  createdByEmail: string | null;

  /**
   * Name of the npm token that created the workload through `npm trust`, when known.
   */
  createdByTokenName: string | null;
};

/**
 * Another workload pinned to the same repository or project.
 */
type RelatedWorkload = {
  /**
   * Workload identifier.
   */
  id: string;

  /**
   * Display name.
   */
  name: string;

  /**
   * Whether the workload is enabled.
   */
  enabled: boolean;
};

/**
 * One workload with its grants, for the detail page.
 */
export type WorkloadDetail = WorkloadSummary & {
  /**
   * Digest of the editable fields, sent back by the edit form so a stale form cannot be saved.
   */
  revision: string;

  /**
   * Package and organization grants held by the workload.
   */
  grants: Array<WorkloadGrant>;

  /**
   * Grants this viewer can change, regardless of the current target search.
   */
  manageableGrantIds: Array<string>;

  /**
   * Public npm registry URL without a trailing slash, or empty when not configured.
   */
  registryUrl: string;

  /**
   * The registry's current OIDC audience (`npm:<host>`).
   */
  currentAudience: string;

  /**
   * Other workloads with the same provider and immutable ids; a token matching several workloads
   * receives the union of their grants.
   */
  relatedWorkloads: Array<RelatedWorkload>;
};

/**
 * Status of an OIDC session token.
 */
export type WorkloadSessionStatus = 'active' | 'expired' | 'revoked';

/**
 * One OIDC session (registry token) a workload contributed to.
 */
export type WorkloadSession = {
  /**
   * Registry token id of the session.
   */
  tokenId: string;

  /**
   * Registry token name.
   */
  tokenName: string;

  /**
   * `publish` for npm's package exchange, `install` for the read-only install exchange.
   */
  kind: OidcSessionKind;

  /**
   * OIDC provider that issued the exchanged token.
   */
  provider: WorkloadProvider;

  /**
   * Whether the token is active, expired, or revoked.
   */
  status: WorkloadSessionStatus;

  /**
   * Repository or `<team>/<project>` asserted by the provider.
   */
  repository: string;

  /**
   * Git ref asserted by the provider.
   */
  ref: string | null;

  /**
   * Commit SHA asserted by the provider.
   */
  sha: string | null;

  /**
   * CI run identifier.
   */
  runId: string | null;

  /**
   * CI run attempt.
   */
  runAttempt: string | null;

  /**
   * Workflow or CI config reference asserted by the provider.
   */
  workflowRef: string | null;

  /**
   * CI or Vercel environment asserted by the provider.
   */
  environment: string | null;

  /**
   * Unverified client-reported metadata, such as a Vercel deployment id or git SHA. Only string
   * values are kept.
   */
  clientMetadata: Record<string, string>;

  /**
   * Unix timestamp of the exchange.
   */
  createdAt: number;

  /**
   * Unix timestamp when the token expires.
   */
  expiresAt: number;

  /**
   * Unix timestamp when the token was revoked, or null.
   */
  revokedAt: number | null;

  /**
   * Unix timestamp of the most recent registry request with the token, or null.
   */
  lastUsedAt: number | null;
};

/**
 * Result of `createWorkload`.
 */
export type CreateWorkloadResult = {
  /**
   * Identifier of the new workload.
   */
  id: string;
};

/**
 * Result of `revokeWorkloadSessions`.
 */
export type RevokeWorkloadSessionsResult = {
  /**
   * Number of live tokens revoked.
   */
  revoked: number;
};

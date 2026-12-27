export { ciSelectorProblem, isLiteralCiEnvironment, isSafeCiComment } from './ci-selectors.ts';
import type { OidcProviderAdapter } from './types.ts';

import { circleciProvider } from './circleci.ts';
import { githubProvider } from './github.ts';
import { gitlabProvider } from './gitlab.ts';

export { CircleCIConfigCreateSchema, CircleCIConfigSchema, circleciProvider } from './circleci.ts';
export {
  GitHubConfigCreateSchema,
  GitHubConfigSchema,
  GitHubWorkflowRefSchema,
  githubProvider,
} from './github.ts';
export {
  GitLabConfigCreateSchema,
  GitLabConfigRefSchema,
  GitLabConfigSchema,
  gitlabProvider,
} from './gitlab.ts';
export type {
  NormalizedTrustedPublisherConfig,
  NormalizedWorkloadConfig,
  OidcAuditMetadata,
  OidcClaims,
  OidcProviderAdapter,
  OidcProviderId,
  OidcSessionMetadata,
  StoredWorkloadIdentity,
  VerifiedProviderClaims,
  WorkloadAuditMetadata,
  WorkloadIdentityKey,
  WorkloadProviderAdapter,
  WorkloadProviderId,
} from './types.ts';
export {
  VERCEL_ENVIRONMENTS,
  hasVercelDefaultAudience,
  type VercelEnvironment,
  type VercelWorkloadClaims,
  VercelWorkloadClaimsSchema,
  VercelWorkloadConfigSchema,
  vercelWorkloadProvider,
} from './vercel.ts';
export {
  MAX_GRANTS_PER_WORKLOAD,
  MAX_PUBLISH_GRANTS_PER_PACKAGE,
  MAX_WORKLOAD_CLAIMS_JSON_LENGTH,
  MAX_WORKLOADS,
} from './limits.ts';
export {
  canonicalizeWorkloadClaims,
  DEFAULT_PUBLISH_GRANT_ACTIONS,
  defaultWorkloadName,
  detectWorkloadProviderByIssuer,
  getWorkloadProviderAdapter,
  grantActionsFromNpmPermissions,
  type NpmGrantActions,
  npmPermissionsFromGrantActions,
  workloadProviderAdapters,
} from './workloads.ts';

export {
  type ConfigProblem,
  decodeStrictOption,
  decodeStrictResult,
  firstProblem,
  isStrictlyValid,
  strictParse,
} from './schema.ts';
export {
  DEFAULT_TRUSTED_PUBLISHER_PERMISSIONS,
  normalizeTrustedPublisherPermissions,
  type TrustedPublisherPermission,
  TrustedPublisherPermissionSchema,
  TrustedPublisherPermissionsSchema,
} from './permissions.ts';

/**
 * Ordered registry of supported OIDC trusted publishing providers.
 */
export const providerAdapters = [githubProvider, gitlabProvider, circleciProvider] as const;

/**
 * Resolves a trusted publishing provider adapter by provider id.
 */
export function getProviderAdapter(provider: unknown): OidcProviderAdapter | null {
  return providerAdapters.find((adapter) => adapter.id === provider) ?? null;
}

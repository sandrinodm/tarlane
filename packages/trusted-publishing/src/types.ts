import type { Schema } from 'effect';

import type { ConfigProblem } from './schema.ts';

/**
 * Supported trusted publishing provider identifiers.
 */
export type OidcProviderId = 'github' | 'gitlab' | 'circleci';

/**
 * JSON claim map carried by an OIDC token or trusted publisher configuration.
 */
export type OidcClaims = Readonly<Record<string, Schema.Json | undefined>>;

/**
 * Standard OIDC claims required by the registry after JWT verification.
 */
export type VerifiedProviderClaims = {
  /**
   * OIDC issuer URL that signed the token.
   */
  issuer: string;

  /**
   * Provider subject claim identifying the external workflow identity.
   */
  subject: string;

  /**
   * Audience claim accepted by the registry for trusted publishing.
   */
  audience: string | Array<string>;

  /**
   * Unix timestamp when the OIDC assertion expires.
   */
  expiresAt: number;

  /**
   * Optional Unix timestamp when the provider issued the token.
   */
  issuedAt: number | null;

  /**
   * Optional Unix timestamp before which the token is not valid.
   */
  notBefore: number | null;

  /**
   * Optional JWT identifier used for replay protection.
   */
  jwtId: string | null;

  /**
   * Provider-specific claim payload used by adapter matchers.
   */
  claims: OidcClaims;
};

/**
 * Normalized provider-specific trusted publisher configuration.
 */
export type NormalizedTrustedPublisherConfig = {
  /**
   * Provider adapter that owns this trusted publisher configuration.
   */
  provider: OidcProviderId;

  /**
   * Canonical JSON stored in D1 for exact round-tripping.
   */
  claimsJson: string;

  /**
   * Parsed provider-specific trusted publisher claims.
   */
  claims: OidcClaims;

  /**
   * Repository or project owner extracted when the provider exposes one.
   */
  repositoryOwner: string | null;

  /**
   * Repository or project name extracted when the provider exposes one.
   */
  repositoryName: string | null;

  /**
   * Internal immutable repository or project id resolved by the dashboard.
   */
  repositoryId?: string | null;

  /**
   * Internal immutable repository owner, namespace, or group id resolved by the dashboard.
   */
  repositoryOwnerId?: string | null;

  /**
   * Workflow or CI configuration filename selector.
   */
  workflowFilename: string | null;

  /**
   * Exact workflow reference selector when configured.
   */
  workflowRef: string | null;

  /**
   * Deployment environment selector when the provider supports one.
   */
  environment: string | null;
};

/**
 * Provider-specific metadata stored on an OIDC session row.
 */
export type OidcSessionMetadata = {
  /**
   * Repository or project path asserted by the provider token.
   */
  repository: string;

  /**
   * Source ref associated with the workflow run.
   */
  ref: string | null;

  /**
   * Commit SHA associated with the workflow run.
   */
  sha: string | null;

  /**
   * Provider workflow, pipeline, or job run identifier.
   */
  runId: string | null;

  /**
   * Provider run attempt identifier when available.
   */
  runAttempt: string | null;

  /**
   * Workflow or CI configuration reference from the provider.
   */
  workflowRef: string | null;

  /**
   * Provider environment name asserted by the workflow.
   */
  environment: string | null;
};

/**
 * Safe provider metadata that can be embedded in registry audit events.
 */
export type OidcAuditMetadata = {
  /**
   * Provider adapter that produced this audit-safe metadata.
   */
  provider: OidcProviderId;

  /**
   * OIDC issuer URL from the provider token.
   */
  issuer: string;

  /**
   * Whether the token carried a non-empty JWT identifier.
   */
  hasJti: boolean;
};

/**
 * Provider adapter contract for trusted publishing.
 */
export type OidcProviderAdapter = {
  /**
   * Stable provider identifier used in D1 and route payloads.
   */
  id: OidcProviderId;

  /**
   * Strict schema for trusted publisher create requests.
   */
  configCreateSchema: Schema.Decoder<unknown>;

  /**
   * Strict schema for trusted publisher response objects.
   */
  configResponseSchema: Schema.Decoder<unknown>;

  /**
   * Whether this provider must send `jti` for replay protection.
   */
  requiresJwtId: boolean;

  /**
   * Checks whether this adapter owns the supplied OIDC issuer.
   */
  matchesIssuer: (issuer: string) => boolean;

  /**
   * Builds the OpenID discovery URL for the supplied issuer.
   */
  discoveryUrl: (issuer: string) => string | null;

  /**
   * Verifies that a discovered JWKS URI is acceptable for the issuer.
   */
  allowsJwksUri: (issuer: string, jwksUri: string) => boolean;

  /**
   * Normalizes provider-specific trusted publisher configuration.
   */
  normalizeConfig: (config: unknown) => NormalizedTrustedPublisherConfig | null;

  /**
   * Builds response configuration from verified provider claims.
   */
  configFromClaims: (
    id: string,
    claims: OidcClaims,
  ) => { id: string; type: OidcProviderId; claims: OidcClaims };

  /**
   * Checks whether normalized trusted publisher configuration accepts a token.
   */
  matches: (config: NormalizedTrustedPublisherConfig, token: VerifiedProviderClaims) => boolean;

  /**
   * Extracts provider metadata persisted with an OIDC session.
   */
  sessionMetadata: (token: VerifiedProviderClaims) => OidcSessionMetadata;

  /**
   * Extracts audit-safe metadata from a verified provider token.
   */
  auditMetadata: (token: VerifiedProviderClaims) => OidcAuditMetadata;
};

/**
 * Provider identifiers accepted for workloads: the trusted publishing providers plus providers that
 * can only receive read access (Vercel).
 */
export type WorkloadProviderId = OidcProviderId | 'vercel';

/**
 * Workload identity as stored in the `workloads` table, used for matching.
 */
export type StoredWorkloadIdentity = {
  /**
   * Provider that owns the workload and evaluates its claims.
   */
  provider: WorkloadProviderId;

  /**
   * Canonical provider claim selectors stored verbatim in `claims_json`.
   */
  claimsJson: string;

  /**
   * Immutable owner id: GitHub owner, GitLab namespace, CircleCI organization, or Vercel team id.
   */
  subjectOwnerId: string;

  /**
   * Immutable subject id: GitHub repository, GitLab project, CircleCI project, or Vercel project
   * id.
   */
  subjectId: string;

  /**
   * Optional audience snapshot; when set, the token audience must contain it.
   */
  audience?: string;
};

/**
 * Result of validating dashboard or `npm trust` workload input.
 */
export type NormalizedWorkloadConfig = {
  /**
   * Provider that owns the workload configuration.
   */
  provider: WorkloadProviderId;

  /**
   * Canonical claims JSON (schema key order, normalized arrays), stored verbatim.
   */
  claimsJson: string;

  /**
   * Parsed canonical provider claims.
   */
  claims: OidcClaims;

  /**
   * Display-only owner label such as the GitHub owner or GitLab top-level namespace.
   */
  subjectOwnerLabel: string | null;

  /**
   * Display-only subject label such as the repository or project name.
   */
  subjectLabel: string | null;

  /**
   * Immutable owner id when the claims carry it (CircleCI, Vercel); null means resolve it.
   */
  subjectOwnerId: string | null;

  /**
   * Immutable subject id when the claims carry it (CircleCI, Vercel); null means resolve it.
   */
  subjectId: string | null;
};

/**
 * Immutable identity key read from a verified token, used for indexed workload lookups.
 */
export type WorkloadIdentityKey = {
  /**
   * Immutable owner id asserted by the token.
   */
  subjectOwnerId: string;

  /**
   * Immutable subject id asserted by the token.
   */
  subjectId: string;
};

/**
 * Safe workload provider metadata that can be embedded in audit events.
 */
export type WorkloadAuditMetadata = {
  /**
   * Provider adapter that produced this audit-safe metadata.
   */
  provider: WorkloadProviderId;

  /**
   * OIDC issuer URL from the provider token.
   */
  issuer: string;

  /**
   * Whether the token carried a non-empty JWT identifier.
   */
  hasJti: boolean;
};

/**
 * Provider adapter contract for workloads (machine identities).
 */
export type WorkloadProviderAdapter = {
  /**
   * Stable provider identifier stored on workload rows.
   */
  id: WorkloadProviderId;

  /**
   * Human-readable provider name for the dashboard.
   */
  label: string;

  /**
   * Whether workloads of this provider may receive publish grants.
   */
  supportsPublish: boolean;

  /**
   * Whether this provider must send `jti` for replay protection.
   */
  requiresJwtId: boolean;

  /**
   * Checks whether this adapter owns the supplied OIDC issuer.
   */
  matchesIssuer: (issuer: string) => boolean;

  /**
   * Builds the OpenID discovery URL for the supplied issuer.
   */
  discoveryUrl: (issuer: string) => string | null;

  /**
   * Verifies that a discovered JWKS URI is acceptable for the issuer.
   */
  allowsJwksUri: (issuer: string, jwksUri: string) => boolean;

  /**
   * Fixed JWKS URI that signs every token of an allowed issuer, or null when the issuer is not
   * allowed or has issuer-specific keys. When present the verifier skips per-issuer discovery and
   * shares key caches across issuers, so an arbitrary issuer string (such as a Vercel team slug)
   * cannot trigger network fetches or grow caches before the signature is checked.
   */
  pinnedJwksUri?: (issuer: string) => string | null;

  /**
   * Strict `{ type, claims }` schema for workload configuration input.
   */
  configSchema: Schema.Decoder<unknown>;

  /**
   * First validation problem for `{ type, claims }` input (unknown keys count as problems), or null
   * when the input is valid. The web UI shows it to the user.
   */
  describeConfigProblem: (input: unknown) => ConfigProblem | null;

  /**
   * Validates `{ type, claims }` input and returns canonical claims, or null when invalid.
   */
  normalizeConfig: (input: unknown) => NormalizedWorkloadConfig | null;

  /**
   * Reads the immutable identity key from a verified token, or null when absent.
   */
  identityKeyFromToken: (token: VerifiedProviderClaims) => WorkloadIdentityKey | null;

  /**
   * Checks whether a stored workload identity accepts a verified token.
   */
  matches: (workload: StoredWorkloadIdentity, token: VerifiedProviderClaims) => boolean;

  /**
   * Extracts provider metadata persisted with an OIDC session.
   */
  sessionMetadata: (token: VerifiedProviderClaims) => OidcSessionMetadata;

  /**
   * Extracts audit-safe metadata from a verified provider token.
   */
  auditMetadata: (token: VerifiedProviderClaims) => WorkloadAuditMetadata;
};

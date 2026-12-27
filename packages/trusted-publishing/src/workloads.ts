import { Option, Order, Predicate, Schema, Struct } from 'effect';
import { sort } from 'effect/Array';

import type { TrustedPublisherPermission } from './permissions.ts';
import type {
  NormalizedTrustedPublisherConfig,
  NormalizedWorkloadConfig,
  OidcClaims,
  OidcProviderAdapter,
  StoredWorkloadIdentity,
  VerifiedProviderClaims,
  WorkloadIdentityKey,
  WorkloadProviderAdapter,
  WorkloadProviderId,
} from './types.ts';

import { optionalAudienceMatches } from './audience.ts';
import { CircleCIConfigCreateSchema, circleciProvider } from './circleci.ts';
import { GitHubConfigCreateSchema, githubProvider } from './github.ts';
import { GitLabConfigCreateSchema, gitlabProvider } from './gitlab.ts';
import { TrustedPublisherPermissionSchema } from './permissions.ts';
import { decodeStrictOption, firstProblem, strictStruct } from './schema.ts';
import { vercelWorkloadProvider } from './vercel.ts';

/**
 * CircleCI issues one OIDC issuer per organization; the organization id is the last issuer path
 * segment.
 */
const CIRCLECI_ISSUER_PATTERN =
  /^https:\/\/oidc\.circleci\.com\/org\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * CircleCI project id claim.
 */
const CIRCLECI_PROJECT_ID_CLAIM = 'oidc.circleci.com/project-id';

/**
 * CircleCI context ids claim, canonicalized as a sorted, deduplicated list.
 */
const CIRCLECI_CONTEXT_IDS_CLAIM = 'oidc.circleci.com/context-ids';

/**
 * Maximum workload name length, matching the `workloads.name` CHECK.
 */
const MAX_WORKLOAD_NAME_LENGTH = 100;

/**
 * Message for a configuration value that is not an object. Shared by the three CI provider adapters
 * so they reject the same way.
 */
const CONFIGURATION_OBJECT_MESSAGE = 'configuration must be an object';

/**
 * Npm action flags carried by a `publish` workload grant.
 */
export type NpmGrantActions = {
  /**
   * Direct `npm publish` (npm permission `createPackage`).
   */
  allowPublish: boolean;

  /**
   * Staged publish for human approval (npm permission `createStagedPackage`).
   */
  allowStage: boolean;

  /**
   * Dist-tag management (npm permission `manageDistTags`).
   */
  allowDistTag: boolean;
};

/**
 * Default actions for new publish grants: publish and stage, npm's default.
 */
export const DEFAULT_PUBLISH_GRANT_ACTIONS: NpmGrantActions = Object.freeze({
  allowPublish: true,
  allowStage: true,
  allowDistTag: false,
});

/**
 * Maps npm trusted publisher permissions to grant action flags.
 */
export function grantActionsFromNpmPermissions(
  permissions: ReadonlyArray<TrustedPublisherPermission>,
): NpmGrantActions {
  return {
    allowPublish: permissions.includes('createPackage'),
    allowStage: permissions.includes('createStagedPackage'),
    allowDistTag: permissions.includes('manageDistTags'),
  };
}

/**
 * Maps grant action flags to npm trusted publisher permissions in npm's documented order.
 */
export function npmPermissionsFromGrantActions(
  actions: NpmGrantActions,
): Array<TrustedPublisherPermission> {
  const enabled: Record<TrustedPublisherPermission, boolean> = {
    createPackage: actions.allowPublish,
    createStagedPackage: actions.allowStage,
    manageDistTags: actions.allowDistTag,
  };
  return TrustedPublisherPermissionSchema.literals.filter((permission) => enabled[permission]);
}

/**
 * GitHub Actions workload adapter wrapping the trusted publishing adapter.
 */
const githubWorkloadProvider = legacyWorkloadProvider({
  legacy: githubProvider,
  label: 'GitHub Actions',
  configSchema: strictStruct(
    Struct.omit(GitHubConfigCreateSchema.fields, ['permissions']),
    CONFIGURATION_OBJECT_MESSAGE,
  ),
  canonicalClaims: (claims) => claims,
  identityKeyFromToken: (token) =>
    identityKey(
      stringIdClaim(token.claims.repository_owner_id),
      stringIdClaim(token.claims.repository_id),
    ),
});

/**
 * GitLab CI/CD workload adapter wrapping the trusted publishing adapter.
 */
const gitlabWorkloadProvider = legacyWorkloadProvider({
  legacy: gitlabProvider,
  label: 'GitLab CI/CD',
  configSchema: strictStruct(
    Struct.omit(GitLabConfigCreateSchema.fields, ['permissions']),
    CONFIGURATION_OBJECT_MESSAGE,
  ),
  canonicalClaims: (claims) => claims,
  identityKeyFromToken: (token) =>
    identityKey(stringIdClaim(token.claims.namespace_id), stringIdClaim(token.claims.project_id)),
});

/**
 * CircleCI workload adapter wrapping the trusted publishing adapter.
 */
const circleciWorkloadProvider = legacyWorkloadProvider({
  legacy: circleciProvider,
  label: 'CircleCI',
  configSchema: strictStruct(
    Struct.omit(CircleCIConfigCreateSchema.fields, ['permissions']),
    CONFIGURATION_OBJECT_MESSAGE,
  ),
  canonicalClaims: (claims) => {
    const contexts = claims[CIRCLECI_CONTEXT_IDS_CLAIM];
    if (!Array.isArray(contexts)) {
      return claims;
    }

    // Context matching is order-insensitive, so the canonical form is sorted
    // and deduplicated; spreading keeps the key in its schema position.
    const uniqueContexts = new Set(contexts.filter(Predicate.isString));
    return {
      ...claims,
      [CIRCLECI_CONTEXT_IDS_CLAIM]: sort([...uniqueContexts], Order.String),
    };
  },
  identityKeyFromToken: (token) => {
    const organizationId = CIRCLECI_ISSUER_PATTERN.exec(token.issuer)?.[1] ?? null;
    const projectId = token.claims[CIRCLECI_PROJECT_ID_CLAIM];
    return identityKey(
      organizationId,
      typeof projectId === 'string' && projectId.length > 0 ? projectId.toLowerCase() : null,
    );
  },
});

/**
 * Ordered registry of workload providers.
 */
export const workloadProviderAdapters: ReadonlyArray<WorkloadProviderAdapter> = Object.freeze([
  githubWorkloadProvider,
  gitlabWorkloadProvider,
  circleciWorkloadProvider,
  vercelWorkloadProvider,
]);

/**
 * Resolves a workload provider adapter by provider id.
 */
export function getWorkloadProviderAdapter(provider: unknown): WorkloadProviderAdapter | null {
  return workloadProviderAdapters.find((adapter) => adapter.id === provider) ?? null;
}

/**
 * Resolves a workload provider adapter by OIDC issuer.
 */
export function detectWorkloadProviderByIssuer(issuer: string): WorkloadProviderAdapter | null {
  return workloadProviderAdapters.find((adapter) => adapter.matchesIssuer(issuer)) ?? null;
}

/**
 * The single canonicalization path for workload claims. Dashboard input, `npm trust` input, and
 * stored rows all go through the provider's `normalizeConfig`, so the same identity always yields
 * byte-identical `claims_json` (schema key order, normalized arrays, UUIDs lowercased).
 */
export function canonicalizeWorkloadClaims(
  provider: unknown,
  claims: unknown,
): { claims: OidcClaims; claimsJson: string } | null {
  const normalized =
    getWorkloadProviderAdapter(provider)?.normalizeConfig({ type: provider, claims }) ?? null;
  return normalized === null
    ? null
    : { claims: normalized.claims, claimsJson: normalized.claimsJson };
}

/**
 * Default display name for a workload. For GitHub, GitLab, and CircleCI it is the same string the
 * workloads migration SQL builds for migrated trusted publishers: `<Provider> <owner>/<name>[ ·
 * <workflow file>][ · <environment>]`, cut to 100 characters (code points, like SQLite `substr`).
 */
export function defaultWorkloadName(config: NormalizedWorkloadConfig): string {
  const subject = subjectDisplay(config);
  const head =
    subject.length === 0
      ? providerNamePrefix(config.provider)
      : `${providerNamePrefix(config.provider)} ${subject}`;
  return Array.from([head, ...nameSelectors(config)].join(' · '))
    .slice(0, MAX_WORKLOAD_NAME_LENGTH)
    .join('');
}

/**
 * Options for wrapping a trusted publishing adapter as a workload adapter.
 */
type LegacyWorkloadProviderOptions = {
  /**
   * Trusted publishing adapter whose matching rules are reused unchanged.
   */
  legacy: OidcProviderAdapter;

  /**
   * Human-readable provider name.
   */
  label: string;

  /**
   * `{ type, claims }` schema: the create schema without `permissions`.
   */
  configSchema: Schema.Decoder<unknown>;

  /**
   * Normalizes validated claims into their canonical form.
   */
  canonicalClaims: (claims: OidcClaims) => OidcClaims;

  /**
   * Reads the immutable identity key from a token of this provider.
   */
  identityKeyFromToken: (token: VerifiedProviderClaims) => WorkloadIdentityKey | null;
};

/**
 * Builds a workload adapter that delegates issuer, normalization, matching, and metadata rules to
 * an existing trusted publishing adapter.
 */
function legacyWorkloadProvider(options: LegacyWorkloadProviderOptions): WorkloadProviderAdapter {
  const { legacy, configSchema } = options;
  const decodeConfig = decodeStrictOption(configSchema);
  return {
    /**
     * Stable provider identifier stored on workload rows.
     */
    id: legacy.id,

    /**
     * Human-readable provider name.
     */
    label: options.label,

    /**
     * CI providers can receive publish grants.
     */
    supportsPublish: true,

    /**
     * Same replay requirement as the trusted publishing adapter.
     */
    requiresJwtId: legacy.requiresJwtId,

    /**
     * Same issuer policy as the trusted publishing adapter.
     */
    matchesIssuer: (issuer) => legacy.matchesIssuer(issuer),

    /**
     * Same discovery URL as the trusted publishing adapter.
     */
    discoveryUrl: (issuer) => legacy.discoveryUrl(issuer),

    /**
     * Same JWKS policy as the trusted publishing adapter.
     */
    allowsJwksUri: (issuer, jwksUri) => legacy.allowsJwksUri(issuer, jwksUri),

    /**
     * Strict `{ type, claims }` schema.
     */
    configSchema,

    /**
     * First validation problem for `{ type, claims }` input, or null when valid.
     */
    describeConfigProblem: (input) => firstProblem(configSchema, input),

    /**
     * Validates input with the trusted publishing rules and canonicalizes the claims.
     */
    normalizeConfig(input) {
      if (Option.isNone(decodeConfig(input))) {
        return null;
      }

      const validated = legacy.normalizeConfig(input);
      if (validated === null) {
        return null;
      }

      const claims = options.canonicalClaims(validated.claims);
      return {
        provider: legacy.id,
        claimsJson: JSON.stringify(claims),
        claims,
        subjectOwnerLabel: validated.repositoryOwner,
        subjectLabel: validated.repositoryName,
        subjectOwnerId: validated.repositoryOwnerId ?? null,
        subjectId: validated.repositoryId ?? null,
      };
    },

    /**
     * Reads the immutable identity key from a token of this provider.
     */
    identityKeyFromToken: (token) =>
      legacy.matchesIssuer(token.issuer) ? options.identityKeyFromToken(token) : null,

    /**
     * Matches exactly like the registry matched trusted publishers: stored claims normalized by the
     * legacy adapter, with the stored immutable ids.
     */
    matches(workload, token) {
      if (
        workload.provider !== legacy.id ||
        !optionalAudienceMatches(token.audience, workload.audience)
      ) {
        return false;
      }

      const config = storedLegacyConfig(legacy, workload);
      return config !== null && legacy.matches(config, token);
    },

    /**
     * Same session metadata as the trusted publishing adapter.
     */
    sessionMetadata: (token) => legacy.sessionMetadata(token),

    /**
     * Same audit metadata as the trusted publishing adapter.
     */
    auditMetadata: (token) => legacy.auditMetadata(token),
  };
}

/**
 * Decoder for stored workload `claims_json` text as a JSON object.
 */
const decodeStoredClaimsObject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.JsonObject),
);

/**
 * Rebuilds the legacy normalized config of a stored workload, with its immutable ids.
 */
function storedLegacyConfig(
  legacy: OidcProviderAdapter,
  workload: StoredWorkloadIdentity,
): NormalizedTrustedPublisherConfig | null {
  const claims = decodeStoredClaimsObject(workload.claimsJson);
  if (Option.isNone(claims)) {
    return null;
  }

  const normalized = legacy.normalizeConfig({ type: legacy.id, claims: claims.value });
  return normalized === null
    ? null
    : Object.assign({}, normalized, {
        repositoryOwnerId: workload.subjectOwnerId,
        repositoryId: workload.subjectId,
      });
}

/**
 * Display prefix per provider, matching the migration SQL `CASE`.
 */
function providerNamePrefix(provider: WorkloadProviderId): string {
  const prefixes: Record<WorkloadProviderId, string> = {
    github: 'GitHub',
    gitlab: 'GitLab',
    circleci: 'CircleCI',
    vercel: 'Vercel',
  };
  return prefixes[provider];
}

/**
 * `owner/name` when both labels exist, else the subject label, else the immutable subject id.
 */
function subjectDisplay(config: NormalizedWorkloadConfig): string {
  if (config.subjectOwnerLabel !== null && config.subjectLabel !== null) {
    return `${config.subjectOwnerLabel}/${config.subjectLabel}`;
  }

  return config.subjectLabel ?? config.subjectId ?? '';
}

/**
 * Selector suffixes: workflow or CI file and environment for GitHub and GitLab, the allowed
 * environments for Vercel, none for CircleCI.
 */
function nameSelectors(config: NormalizedWorkloadConfig): Array<string> {
  const claims = config.claims;
  if (config.provider === 'vercel') {
    const environments = [
      ...stringArray(claims.environments),
      ...stringArray(claims.custom_environment_ids),
    ];
    return environments.length === 0 ? [] : [environments.join(', ')];
  }

  if (config.provider === 'circleci') {
    return [];
  }

  const workflow = config.provider === 'github' ? claims.workflow_ref : claims.ci_config_ref_uri;
  const selectors: Array<string> = [];
  if (Predicate.isObject(workflow) && typeof workflow.file === 'string') {
    selectors.push(workflow.file);
  }

  if (typeof claims.environment === 'string') {
    selectors.push(claims.environment);
  }

  return selectors;
}

/**
 * Builds an identity key when both ids are present.
 */
function identityKey(
  subjectOwnerId: string | null,
  subjectId: string | null,
): WorkloadIdentityKey | null {
  return subjectOwnerId === null || subjectId === null ? null : { subjectOwnerId, subjectId };
}

/**
 * Reads provider id claims as strings: non-blank strings, or positive safe integers rendered in
 * decimal (same semantics as the adapters' matchers).
 */
function stringIdClaim(value: unknown): string | null {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value;
  }

  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }

  return null;
}

/**
 * Reads the string elements of an array claim.
 */
function stringArray(value: unknown): Array<string> {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

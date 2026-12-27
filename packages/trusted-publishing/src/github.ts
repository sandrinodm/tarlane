import { Option, Predicate, Schema } from 'effect';

import type {
  NormalizedTrustedPublisherConfig,
  OidcAuditMetadata,
  OidcClaims,
  OidcProviderAdapter,
} from './types.ts';

import { isSafeFileSelector } from './ci-selectors.ts';
import { GITHUB_REPOSITORY_PATTERN, isGitHubRepositoryClaim } from './identity.ts';
import { OptionalTrustedPublisherPermissionsSchema } from './permissions.ts';
import {
  claimsStruct,
  decodeStrictOption,
  nonEmptyString,
  optionalString,
  requiredPatternString,
  requiredNonEmptyString,
  strictStruct,
  TrustedPublisherConfigIdSchema,
  typeLiteral,
} from './schema.ts';

/**
 * The GitHub Actions OIDC issuer. Tokens from any other issuer never match a GitHub trusted
 * publisher.
 */
const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';

/**
 * Message for a configuration value that is not an object. Shared by the create and response
 * schemas so both reject the same way.
 */
const CONFIGURATION_OBJECT_MESSAGE = 'configuration must be an object';

/**
 * GitHub Actions workflow claim selector.
 */
export const GitHubWorkflowRefSchema = Schema.Union([
  nonEmptyString(),
  strictStruct({
    /**
     * GitHub Actions workflow filename to match.
     */
    file: requiredNonEmptyString(),
  }),
]);

/**
 * Message for a workflow selector that is neither a string nor `{ file }`.
 */
const WORKFLOW_REF_MESSAGE = 'must be a workflow reference string or { file }';

/**
 * GitHub Actions trusted publisher create configuration schema.
 */
export const GitHubConfigCreateSchema = strictStruct(
  {
    /**
     * Trusted publisher provider identifier.
     */
    type: typeLiteral('github'),

    /**
     * GitHub-specific OIDC claims used to authorize publishing.
     */
    claims: claimsStruct({
      /**
       * GitHub repository in `owner/name` form.
       */
      repository: requiredPatternString(GITHUB_REPOSITORY_PATTERN, 'must look like owner/name'),

      /**
       * Optional exact workflow reference or workflow file selector.
       */
      workflow_ref: Schema.optional(GitHubWorkflowRefSchema).annotate({
        message: WORKFLOW_REF_MESSAGE,
      }),

      /**
       * Optional GitHub environment name.
       */
      environment: optionalString(),
    }),

    /**
     * Npm trusted publisher permissions; defaults to publish and stage.
     */
    permissions: OptionalTrustedPublisherPermissionsSchema,
  },
  CONFIGURATION_OBJECT_MESSAGE,
);

/**
 * GitHub Actions trusted publisher response configuration schema.
 */
export const GitHubConfigSchema = strictStruct(
  {
    ...GitHubConfigCreateSchema.fields,

    /**
     * Stable trusted publisher configuration identifier.
     */
    id: TrustedPublisherConfigIdSchema,
  },
  CONFIGURATION_OBJECT_MESSAGE,
);

/**
 * Decoder for create payloads; unknown keys are errors.
 */
const decodeGitHubConfig = decodeStrictOption(GitHubConfigCreateSchema);

/**
 * GitHub Actions trusted publishing provider adapter.
 */
export const githubProvider: OidcProviderAdapter = {
  /**
   * Stable identifier used to relate this value to D1 rows and audit events. This field is part of
   * GitHub Actions trusted publisher matching.
   */
  id: 'github',

  /**
   * Strict schema used for create requests. This field is part of GitHub Actions trusted publisher
   * matching.
   */
  configCreateSchema: GitHubConfigCreateSchema,

  /**
   * Strict schema used for response payloads. This field is part of GitHub Actions trusted
   * publisher matching.
   */
  configResponseSchema: GitHubConfigSchema,

  /**
   * Whether this provider requires `jti` replay protection. This field is part of GitHub Actions
   * trusted publisher matching.
   */
  requiresJwtId: true,

  /**
   * Whether the token issuer is the GitHub Actions OIDC issuer.
   */
  matchesIssuer: (issuer) => issuer === GITHUB_ISSUER,

  /**
   * OpenID discovery URL for the GitHub Actions issuer, or null for any other issuer.
   */
  discoveryUrl: (issuer) =>
    issuer === GITHUB_ISSUER ? `${GITHUB_ISSUER}/.well-known/openid-configuration` : null,

  /**
   * Whether a discovered JWKS URI is trusted: only same-origin URIs from the GitHub Actions issuer.
   */
  allowsJwksUri: (issuer, jwksUri) => issuer === GITHUB_ISSUER && sameOrigin(issuer, jwksUri),

  /**
   * Normalizes create payloads into a provider-neutral trust record. The adapter stores canonical
   * claims JSON while extracting fields useful for indexing and duplicate detection.
   */
  normalizeConfig(config) {
    const parsed = decodeGitHubConfig(config);
    return Option.isSome(parsed) ? normalizeGitHubClaims(parsed.value.claims) : null;
  },

  /**
   * Builds the npm-compatible trusted publisher response object. The route returns the original
   * provider claim shape plus the registry configuration id.
   */
  configFromClaims(id, claims) {
    return { id, type: 'github', claims };
  },

  /**
   * Checks whether verified OIDC claims satisfy this trusted publisher rule. Provider-specific
   * claim names and partial-match semantics stay inside the adapter.
   */
  matches(config, token) {
    return (
      token.issuer === GITHUB_ISSUER &&
      exactStringClaim(config.claims.repository, token.claims.repository) &&
      immutableRepositoryIdentityMatches(config, token.claims) &&
      workflowClaimMatches(
        config.claims.workflow_ref,
        token.claims.workflow_ref,
        config.claims.repository,
      ) &&
      optionalExactStringClaim(config.claims.environment, token.claims.environment)
    );
  },

  /**
   * Extracts safe workflow metadata for the OIDC session row. The exchange stores these fields for
   * audit correlation without exposing raw tokens.
   */
  sessionMetadata(token) {
    return {
      repository: optionalStringClaim(token.claims.repository) ?? '',
      ref: optionalStringClaim(token.claims.ref),
      sha: optionalStringClaim(token.claims.sha),
      runId: optionalStringClaim(token.claims.run_id),
      runAttempt: optionalStringClaim(token.claims.run_attempt),
      workflowRef: optionalStringClaim(token.claims.workflow_ref),
      environment: optionalStringClaim(token.claims.environment),
    };
  },

  /**
   * Returns audit-safe provider metadata for exchange events. Raw subjects and JWT identifiers are
   * intentionally excluded from this object.
   */
  auditMetadata(token): OidcAuditMetadata {
    return { provider: 'github', issuer: token.issuer, hasJti: token.jwtId !== null };
  },
};

/**
 * Turns the `claims` of a create payload into the stored trust record. Returns null when the
 * repository claim is malformed or the workflow selector is empty.
 */
function normalizeGitHubClaims(claims: {
  repository: string;
  workflow_ref?: string | { file: string } | undefined;
  environment?: string | undefined;
}): NormalizedTrustedPublisherConfig | null {
  const repositoryParts = claims.repository.split('/');
  const repositoryOwner = repositoryParts[0];
  const repositoryName = repositoryParts[1];
  if (
    !isGitHubRepositoryClaim(claims.repository) ||
    !isNonEmptyString(repositoryOwner) ||
    !isNonEmptyString(repositoryName)
  ) {
    return null;
  }

  const workflow = normalizeWorkflowClaim(claims.workflow_ref);
  if (workflow === null) {
    return null;
  }

  return {
    provider: 'github',
    claimsJson: JSON.stringify(claims),
    claims,
    repositoryOwner,
    repositoryName,
    workflowFilename: workflow.workflowFilename,
    workflowRef: workflow.workflowRef,
    environment: claims.environment ?? null,
  };
}

/**
 * Whether the token's workflow claim satisfies the configured `workflow_ref`. A string selector
 * must equal the claim exactly. A `{ file }` selector needs the claim to name that workflow file in
 * this repository. No selector matches any workflow.
 */
function workflowClaimMatches(
  configured: unknown,
  tokenValue: unknown,
  repository: unknown,
): boolean {
  if (configured === undefined) {
    return true;
  }

  if (typeof configured === 'string') {
    return tokenValue === configured;
  }

  if (
    !Predicate.isObject(configured) ||
    !isNonEmptyString(configured.file) ||
    !isNonEmptyString(tokenValue)
  ) {
    return false;
  }

  return (
    isNonEmptyString(repository) &&
    githubWorkflowFileMatches(tokenValue, repository, configured.file)
  );
}

/**
 * Matches the git ref suffix GitHub appends after `@` in `workflow_ref`: either a full ref name
 * (`refs/...`) or a 40-character lowercase hex commit SHA.
 */
const GITHUB_WORKFLOW_REF_SUFFIX = /^(?:refs\/.+|[0-9a-f]{40})$/;

/**
 * Whether the workflow ref points at `file` in the repository's workflows folder, followed by `@`
 * and a git ref or commit SHA rather than a continuation of another workflow filename.
 */
function githubWorkflowFileMatches(workflowRef: string, repository: string, file: string): boolean {
  if (!isSafeFileSelector(file)) {
    return false;
  }

  const prefix = `${repository}/.github/workflows/${file}@`;
  if (!workflowRef.startsWith(prefix)) {
    return false;
  }

  return GITHUB_WORKFLOW_REF_SUFFIX.test(workflowRef.slice(prefix.length));
}

/**
 * Whether the immutable repository and owner ids stored on the trust record equal the ids in the
 * token. A record that lacks either id never matches.
 */
function immutableRepositoryIdentityMatches(
  config: NormalizedTrustedPublisherConfig,
  claims: OidcClaims,
): boolean {
  if (config.repositoryId === null || config.repositoryId === undefined) {
    return false;
  }

  if (config.repositoryOwnerId === null || config.repositoryOwnerId === undefined) {
    return false;
  }

  return (
    config.repositoryId === stringClaim(claims.repository_id) &&
    config.repositoryOwnerId === stringClaim(claims.repository_owner_id)
  );
}

/**
 * Normalizes the `workflow_ref` claim into the stored filename and ref. An absent claim stores
 * neither. An empty string or an empty `file` makes the whole configuration invalid.
 */
function normalizeWorkflowClaim(value: string | { file: string } | undefined): {
  workflowFilename: string | null;
  workflowRef: string | null;
} | null {
  if (value === undefined) {
    return { workflowFilename: null, workflowRef: null };
  }

  if (typeof value === 'string') {
    return value.length > 0 ? { workflowFilename: null, workflowRef: value } : null;
  }

  return value.file.length > 0 ? { workflowFilename: value.file, workflowRef: null } : null;
}

/**
 * Whether a configured string is present and equals the token's claim.
 */
function exactStringClaim(configValue: unknown, tokenValue: unknown): boolean {
  return isNonEmptyString(configValue) && tokenValue === configValue;
}

/**
 * An unset configured value matches any token; otherwise the claim must equal it.
 */
function optionalExactStringClaim(configValue: unknown, tokenValue: unknown): boolean {
  return configValue === undefined || exactStringClaim(configValue, tokenValue);
}

/**
 * Returns the claim when it is a string, and null otherwise.
 */
function optionalStringClaim(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * Reads provider id claims as strings for trusted publisher matching.
 */
function stringClaim(value: unknown): string | null {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value;
  }

  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }

  return null;
}

/**
 * Whether both URLs have the same origin. A URL that does not parse is never the same origin as
 * anything.
 */
function sameOrigin(issuer: string, jwksUri: string): boolean {
  try {
    return new URL(issuer).origin === new URL(jwksUri).origin;
  } catch {
    return false;
  }
}

/**
 * Whether a value is a string with at least one character.
 */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

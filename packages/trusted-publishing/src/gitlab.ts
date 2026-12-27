import { Option, Predicate, Schema } from 'effect';

import type {
  NormalizedTrustedPublisherConfig,
  OidcAuditMetadata,
  OidcClaims,
  OidcProviderAdapter,
} from './types.ts';

import { isSafeFileSelector } from './ci-selectors.ts';
import { GITLAB_PROJECT_PATH_PATTERN, isGitLabProjectPathClaim } from './identity.ts';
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
 * The GitLab CI OIDC issuer. Tokens from any other issuer never match a GitLab trusted publisher.
 */
const GITLAB_ISSUER = 'https://gitlab.com';

/**
 * Host that prefixes the scheme-less `ci_config_ref_uri` claim GitLab emits.
 */
const GITLAB_HOST = 'gitlab.com';

/**
 * GitLab CI configuration claim selector.
 */
export const GitLabConfigRefSchema = Schema.Union([
  nonEmptyString(),
  strictStruct({
    /**
     * GitLab CI configuration filename to match.
     */
    file: requiredNonEmptyString(),
  }),
]);

/**
 * Message for a CI config selector that is neither a string nor `{ file }`.
 */
const CONFIG_REF_MESSAGE = 'must be a CI config reference string or { file }';

/**
 * Message for a configuration value that is not an object. Shared by the create and response
 * schemas so both reject the same way.
 */
const CONFIGURATION_OBJECT_MESSAGE = 'configuration must be an object';

/**
 * GitLab Pipelines trusted publisher create configuration schema.
 */
export const GitLabConfigCreateSchema = strictStruct(
  {
    /**
     * Trusted publisher provider identifier.
     */
    type: typeLiteral('gitlab'),

    /**
     * GitLab-specific OIDC claims used to authorize publishing.
     */
    claims: claimsStruct({
      /**
       * GitLab project path in `group/project` or nested group form.
       */
      project_path: requiredPatternString(
        GITLAB_PROJECT_PATH_PATTERN,
        'must look like group/project',
      ),

      /**
       * Optional exact CI config reference or config file selector.
       */
      ci_config_ref_uri: Schema.optional(GitLabConfigRefSchema).annotate({
        message: CONFIG_REF_MESSAGE,
      }),

      /**
       * Optional GitLab environment name.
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
 * GitLab Pipelines trusted publisher response configuration schema.
 */
export const GitLabConfigSchema = strictStruct(
  {
    ...GitLabConfigCreateSchema.fields,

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
const decodeGitLabConfig = decodeStrictOption(GitLabConfigCreateSchema);

/**
 * GitLab Pipelines trusted publishing provider adapter.
 */
export const gitlabProvider: OidcProviderAdapter = {
  /**
   * Stable identifier used to relate this value to D1 rows and audit events. This field is part of
   * GitLab CI trusted publisher matching.
   */
  id: 'gitlab',

  /**
   * Strict schema used for create requests. This field is part of GitLab CI trusted publisher
   * matching.
   */
  configCreateSchema: GitLabConfigCreateSchema,

  /**
   * Strict schema used for response payloads. This field is part of GitLab CI trusted publisher
   * matching.
   */
  configResponseSchema: GitLabConfigSchema,

  /**
   * Whether this provider requires `jti` replay protection. This field is part of GitLab CI trusted
   * publisher matching.
   */
  requiresJwtId: true,

  /**
   * Whether the token issuer is the GitLab CI OIDC issuer.
   */
  matchesIssuer: (issuer) => issuer === GITLAB_ISSUER,

  /**
   * OpenID discovery URL for the GitLab CI issuer, or null for any other issuer.
   */
  discoveryUrl: (issuer) =>
    issuer === GITLAB_ISSUER ? `${GITLAB_ISSUER}/.well-known/openid-configuration` : null,

  /**
   * Whether a discovered JWKS URI is trusted: only same-origin URIs from the GitLab CI issuer.
   */
  allowsJwksUri: (issuer, jwksUri) => issuer === GITLAB_ISSUER && sameOrigin(issuer, jwksUri),

  /**
   * Normalizes create payloads into a provider-neutral trust record. The adapter stores canonical
   * claims JSON while extracting fields useful for indexing and duplicate detection.
   */
  normalizeConfig(config) {
    const decoded = decodeGitLabConfig(config);
    if (Option.isNone(decoded)) {
      return null;
    }

    const { claims } = decoded.value;
    if (!isGitLabProjectPathClaim(claims.project_path)) {
      return null;
    }

    const projectPathParts = claims.project_path.split('/');
    const repositoryOwner = projectPathParts[0];
    if (projectPathParts.length < 2 || !isNonEmptyString(repositoryOwner)) {
      return null;
    }

    if (projectPathParts.some((part) => !isNonEmptyString(part))) {
      return null;
    }

    const workflow = normalizeWorkflowClaim(claims.ci_config_ref_uri);
    if (workflow === null) {
      return null;
    }

    return {
      provider: 'gitlab',
      claimsJson: JSON.stringify(claims),
      claims,
      repositoryOwner,
      repositoryName: projectPathParts.slice(1).join('/'),
      workflowFilename: workflow.workflowFilename,
      workflowRef: workflow.workflowRef,
      environment: claims.environment ?? null,
    };
  },

  /**
   * Builds the npm-compatible trusted publisher response object. The route returns the original
   * provider claim shape plus the registry configuration id.
   */
  configFromClaims(id, claims) {
    return { id, type: 'gitlab', claims };
  },

  /**
   * Checks whether verified OIDC claims satisfy this trusted publisher rule. Provider-specific
   * claim names and partial-match semantics stay inside the adapter.
   */
  matches(config, token) {
    return (
      token.issuer === GITLAB_ISSUER &&
      exactStringClaim(config.claims.project_path, token.claims.project_path) &&
      immutableProjectIdentityMatches(config, token.claims) &&
      workflowClaimMatches(
        config.claims.ci_config_ref_uri,
        token.claims.ci_config_ref_uri,
        config.claims.project_path,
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
      repository: optionalStringClaim(token.claims.project_path) ?? '',
      ref: optionalStringClaim(token.claims.ref),
      sha: optionalStringClaim(token.claims.sha),
      runId:
        optionalStringClaim(token.claims.pipeline_id) ?? optionalStringClaim(token.claims.job_id),
      runAttempt: null,
      workflowRef: optionalStringClaim(token.claims.ci_config_ref_uri),
      environment: optionalStringClaim(token.claims.environment),
    };
  },

  /**
   * Returns audit-safe provider metadata for exchange events. Raw subjects and JWT identifiers are
   * intentionally excluded from this object.
   */
  auditMetadata(token): OidcAuditMetadata {
    return { provider: 'gitlab', issuer: token.issuer, hasJti: token.jwtId !== null };
  },
};

/**
 * Whether the token's CI config claim satisfies the configured `ci_config_ref_uri`. A string
 * selector must equal the claim exactly. A `{ file }` selector needs the claim to name that config
 * file in this project. No selector matches any pipeline.
 */
function workflowClaimMatches(
  configured: unknown,
  tokenValue: unknown,
  projectPath: unknown,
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
    isNonEmptyString(projectPath) &&
    gitLabConfigFileMatches(tokenValue, projectPath, configured.file)
  );
}

/**
 * Matches the git ref suffix GitLab appends after `@` or `#` in `ci_config_ref_uri`: either a full
 * ref name (`refs/...`) or a 40-character lowercase hex commit SHA.
 */
const GITLAB_REF_SUFFIX = /^(?:refs\/.+|[0-9a-f]{40})$/;

/**
 * Matches a nested ref boundary inside a candidate suffix, rejecting sibling directory paths like
 * `.gitlab-ci.yml@refs/heads/evil.yml@refs/heads/main`.
 */
const NESTED_GITLAB_REF_BOUNDARY = /(?:@|#)(?:refs\/|[0-9a-f]{40}$)/;

/**
 * Whether the `ci_config_ref_uri` claim names `file` in this project, followed by `@` or `#` and a
 * git ref or commit SHA rather than a continuation of another file path.
 */
function gitLabConfigFileMatches(
  ciConfigRefUri: string,
  projectPath: string,
  file: string,
): boolean {
  if (!isSafeFileSelector(file)) {
    return false;
  }

  // GitLab documents `ci_config_ref_uri` without a scheme, e.g.
  // `gitlab.com/group/project//.gitlab-ci.yml@refs/heads/main`; a scheme is
  // tolerated in case a deployment prefixes one.
  const unschemed = ciConfigRefUri.startsWith('https://')
    ? ciConfigRefUri.slice('https://'.length)
    : ciConfigRefUri;
  const prefix = `${GITLAB_HOST}/${projectPath}//${file}`;
  if (!unschemed.startsWith(prefix)) {
    return false;
  }

  const delimiter = unschemed.charAt(prefix.length);
  if (delimiter !== '@' && delimiter !== '#') {
    return false;
  }

  const suffix = unschemed.slice(prefix.length + 1);
  return GITLAB_REF_SUFFIX.test(suffix) && !NESTED_GITLAB_REF_BOUNDARY.test(suffix);
}

/**
 * Whether the immutable project and namespace ids stored on the trust record equal the ids in the
 * token. A record that lacks either id never matches.
 */
function immutableProjectIdentityMatches(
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
    config.repositoryId === stringClaim(claims.project_id) &&
    config.repositoryOwnerId === stringClaim(claims.namespace_id)
  );
}

/**
 * Normalizes the `ci_config_ref_uri` claim into the stored filename and ref. An absent claim stores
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

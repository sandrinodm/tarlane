import { Option, Schema, SchemaGetter } from 'effect';

import type {
  NormalizedTrustedPublisherConfig,
  OidcAuditMetadata,
  OidcProviderAdapter,
} from './types.ts';

import { OptionalTrustedPublisherPermissionsSchema } from './permissions.ts';
import {
  claimsStruct,
  decodeStrictOption,
  REQUIRED_MESSAGE,
  strictStruct,
  TrustedPublisherConfigIdSchema,
  typeLiteral,
} from './schema.ts';

/**
 * CircleCI issues one OIDC issuer per organization: `https://oidc.circleci.com/org/<organization
 * id>`.
 */
const CIRCLECI_ISSUER_PATTERN =
  /^https:\/\/oidc\.circleci\.com\/org\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * CircleCI organization id claim.
 */
const ORG_ID_CLAIM = 'oidc.circleci.com/org-id';

/**
 * CircleCI project id claim.
 */
const PROJECT_ID_CLAIM = 'oidc.circleci.com/project-id';

/**
 * CircleCI pipeline definition id claim.
 */
const PIPELINE_DEFINITION_ID_CLAIM = 'oidc.circleci.com/pipeline-definition-id';

/**
 * CircleCI context ids claim (array).
 */
const CONTEXT_IDS_CLAIM = 'oidc.circleci.com/context-ids';

/**
 * CircleCI repository origin claim, `<vcs host>/<org>/<repo>`.
 */
const VCS_ORIGIN_CLAIM = 'oidc.circleci.com/vcs-origin';

/**
 * Message for a value that is not a UUID.
 */
const UUID_MESSAGE = 'must be a UUID';

/**
 * Message for a configuration value that is not an object. Shared by the create and response
 * schemas so both reject the same way.
 */
const CONFIGURATION_OBJECT_MESSAGE = 'configuration must be an object';

/**
 * Lowercase UUID, the format CircleCI uses for organization, project, pipeline definition, and
 * context ids. Input may use either case; the output is lowercased.
 */
const UuidSchema = Schema.String.annotate({ message: UUID_MESSAGE })
  .check(
    Schema.isPattern(
      /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
      {
        message: UUID_MESSAGE,
      },
    ),
  )
  .pipe(
    Schema.decodeTo(Schema.String, {
      decode: SchemaGetter.transform((value) => value.toLowerCase()),
      encode: SchemaGetter.passthrough(),
    }),
  );

/**
 * A required UUID claim.
 */
const requiredUuid = () =>
  UuidSchema.pipe(Schema.annotateKey({ messageMissingKey: REQUIRED_MESSAGE }));

/**
 * CircleCI trusted publisher create configuration schema.
 */
export const CircleCIConfigCreateSchema = strictStruct(
  {
    /**
     * Trusted publisher provider identifier.
     */
    type: typeLiteral('circleci'),

    /**
     * CircleCI OIDC claims used to authorize publishing.
     */
    claims: claimsStruct({
      /**
       * CircleCI organization id; also the last segment of the token issuer.
       */
      [ORG_ID_CLAIM]: requiredUuid(),

      /**
       * CircleCI project id.
       */
      [PROJECT_ID_CLAIM]: requiredUuid(),

      /**
       * Pipeline definition id the publishing job must run in.
       */
      [PIPELINE_DEFINITION_ID_CLAIM]: requiredUuid(),

      /**
       * Optional contexts; the job must use at least one of them.
       */
      [CONTEXT_IDS_CLAIM]: Schema.optional(
        Schema.Array(UuidSchema).check(
          Schema.isMinLength(1, { message: 'must list at least one context id' }),
        ),
      ).annotate({ message: 'must be a list of UUIDs' }),

      /**
       * Repository the job runs for, as `<vcs host>/<org>/<repo>`.
       */
      [VCS_ORIGIN_CLAIM]: Schema.String.annotate({ message: 'must be a string' })
        .check(
          Schema.isPattern(/^[^/\s]+\/[^/\s]+\/[^\s]+$/, {
            message: 'must look like <vcs host>/<org>/<repo>',
          }),
        )
        .pipe(Schema.annotateKey({ messageMissingKey: REQUIRED_MESSAGE })),
    }),

    /**
     * Npm trusted publisher permissions; defaults to publish and stage.
     */
    permissions: OptionalTrustedPublisherPermissionsSchema,
  },
  CONFIGURATION_OBJECT_MESSAGE,
);

/**
 * CircleCI trusted publisher response configuration schema.
 */
export const CircleCIConfigSchema = strictStruct(
  {
    ...CircleCIConfigCreateSchema.fields,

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
const decodeCircleCIConfig = decodeStrictOption(CircleCIConfigCreateSchema);

/**
 * CircleCI trusted publishing provider adapter.
 *
 * CircleCI ids are immutable UUIDs, so the organization and project ids act as the repository
 * identity directly and no API lookup is needed.
 */
export const circleciProvider: OidcProviderAdapter = {
  /**
   * Stable provider identifier stored on trusted publisher rows.
   */
  id: 'circleci',

  /**
   * Strict schema used for create requests.
   */
  configCreateSchema: CircleCIConfigCreateSchema,

  /**
   * Strict schema used for response payloads.
   */
  configResponseSchema: CircleCIConfigSchema,

  /**
   * CircleCI's documented OIDC claims do not include `jti`; one is used for replay protection when
   * present, otherwise the registry consumes a replay nonce derived from the token's signed header
   * and payload.
   */
  requiresJwtId: false,

  /**
   * Whether the issuer is a CircleCI organization issuer.
   */
  matchesIssuer: (issuer) => CIRCLECI_ISSUER_PATTERN.test(issuer),

  /**
   * OpenID discovery URL for a CircleCI organization issuer.
   */
  discoveryUrl: (issuer) =>
    CIRCLECI_ISSUER_PATTERN.test(issuer) ? `${issuer}/.well-known/openid-configuration` : null,

  /**
   * Only JWKS URIs on CircleCI's OIDC origin under the same organization.
   */
  allowsJwksUri: (issuer, jwksUri) =>
    CIRCLECI_ISSUER_PATTERN.test(issuer) && isUriUnderIssuer(issuer, jwksUri),

  /**
   * Normalizes create payloads into a provider-neutral trust record.
   */
  normalizeConfig(config) {
    const parsed = decodeCircleCIConfig(config);
    if (Option.isNone(parsed)) {
      return null;
    }

    const claims = parsed.value.claims;
    const [, owner, ...repository] = claims[VCS_ORIGIN_CLAIM].split('/');
    return {
      provider: 'circleci',
      claimsJson: JSON.stringify(claims),
      claims,
      repositoryOwner: owner ?? null,
      repositoryName: repository.join('/') || null,
      repositoryId: claims[PROJECT_ID_CLAIM],
      repositoryOwnerId: claims[ORG_ID_CLAIM],
      workflowFilename: null,
      workflowRef: claims[PIPELINE_DEFINITION_ID_CLAIM],
      environment: null,
    } satisfies NormalizedTrustedPublisherConfig;
  },

  /**
   * Builds the npm-compatible trusted publisher response object.
   */
  configFromClaims(id, claims) {
    return { id, type: 'circleci', claims };
  },

  /**
   * Checks whether verified CircleCI claims satisfy this trusted publisher.
   */
  matches(config, token) {
    const organizationId = CIRCLECI_ISSUER_PATTERN.exec(token.issuer)?.[1];
    const configured = config.claims;
    return (
      organizationId !== undefined &&
      organizationId === configured[ORG_ID_CLAIM] &&
      config.repositoryOwnerId === organizationId &&
      config.repositoryId === configured[PROJECT_ID_CLAIM] &&
      optionalClaimMatches(token.claims[ORG_ID_CLAIM], organizationId) &&
      lowercaseClaim(token.claims[PROJECT_ID_CLAIM]) === configured[PROJECT_ID_CLAIM] &&
      lowercaseClaim(token.claims[PIPELINE_DEFINITION_ID_CLAIM]) ===
        configured[PIPELINE_DEFINITION_ID_CLAIM] &&
      token.claims[VCS_ORIGIN_CLAIM] === configured[VCS_ORIGIN_CLAIM] &&
      contextsMatch(configured[CONTEXT_IDS_CLAIM], token.claims[CONTEXT_IDS_CLAIM])
    );
  },

  /**
   * Extracts safe pipeline metadata for the OIDC session row.
   */
  sessionMetadata(token) {
    return {
      repository: stringClaim(token.claims[VCS_ORIGIN_CLAIM]) ?? '',
      ref: stringClaim(token.claims['oidc.circleci.com/vcs-ref']),
      sha: null,
      runId:
        stringClaim(token.claims['oidc.circleci.com/job-id']) ??
        stringClaim(token.claims['oidc.circleci.com/workflow-id']),
      runAttempt: null,
      workflowRef: stringClaim(token.claims[PIPELINE_DEFINITION_ID_CLAIM]),
      environment: null,
    };
  },

  /**
   * Returns audit-safe provider metadata for exchange events.
   */
  auditMetadata(token): OidcAuditMetadata {
    return { provider: 'circleci', issuer: token.issuer, hasJti: token.jwtId !== null };
  },
};

/**
 * Characters of a plain URL path: no escapes, query or fragment.
 */
const PLAIN_PATH_PATTERN = /^[A-Za-z0-9._~/-]+$/;

/**
 * Whether a URI is the normalized form of a path below the issuer. Dot segments would leave the
 * organization's path once the URL is parsed, so the text must equal its parsed form.
 */
function isUriUnderIssuer(issuer: string, uri: string): boolean {
  const prefix = `${issuer}/`;
  return (
    uri.startsWith(prefix) &&
    PLAIN_PATH_PATTERN.test(uri.slice(prefix.length)) &&
    new URL(uri).href === uri
  );
}

/**
 * Configured contexts require the job to run with at least one of them.
 */
function contextsMatch(configured: unknown, tokenValue: unknown): boolean {
  if (configured === undefined) {
    return true;
  }

  if (!Array.isArray(configured) || !Array.isArray(tokenValue)) {
    return false;
  }

  const tokenContexts = new Set(tokenValue.map(lowercaseClaim));
  return configured.some((context) => tokenContexts.has(lowercaseClaim(context)));
}

/**
 * A claim that may be absent, but must match when present.
 */
function optionalClaimMatches(tokenValue: unknown, expected: string): boolean {
  return tokenValue === undefined || lowercaseClaim(tokenValue) === expected;
}

/**
 * Reads a string claim, lowercased for UUID comparison.
 */
function lowercaseClaim(value: unknown): string | null {
  return typeof value === 'string' ? value.toLowerCase() : null;
}

/**
 * Reads an optional string claim.
 */
function stringClaim(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

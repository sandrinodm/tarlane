import { Option, Order, Schema, SchemaGetter } from 'effect';
import { sort } from 'effect/Array';

import type {
  NormalizedWorkloadConfig,
  OidcClaims,
  WorkloadAuditMetadata,
  WorkloadProviderAdapter,
} from './types.ts';

import { optionalAudienceMatches } from './audience.ts';
import {
  decodeStrictOption,
  firstProblem,
  REQUIRED_MESSAGE,
  strictStruct,
  typeLiteral,
} from './schema.ts';

/**
 * Vercel OIDC issuers: the global issuer or the team issuer `https://oidc.vercel.com/<team slug>`.
 * The slug does not bind a team (all issuers share signing keys), so authorization binds to
 * `owner_id` only.
 */
const VERCEL_ISSUER_PATTERN = /^https:\/\/oidc\.vercel\.com(\/[a-z0-9][a-z0-9-]{0,99})?$/;

/**
 * JWKS served by Vercel's global issuer; team issuers publish the same keys.
 */
const VERCEL_GLOBAL_JWKS_URI = 'https://oidc.vercel.com/.well-known/jwks';

/**
 * Prefix of Vercel's default token audience `https://vercel.com/<team slug>`, which is shared with
 * every backend a project talks to and never accepted.
 */
const VERCEL_DEFAULT_AUDIENCE_PREFIX = 'https://vercel.com/';

/**
 * Vercel environments a workload can allow, in canonical (alphabetical) order.
 */
export const VERCEL_ENVIRONMENTS = ['development', 'preview', 'production'] as const;

/**
 * A Vercel environment name.
 */
export type VercelEnvironment = (typeof VERCEL_ENVIRONMENTS)[number];

/**
 * Maximum number of custom environment ids on one Vercel workload.
 */
const MAX_CUSTOM_ENVIRONMENT_IDS = 20;

/**
 * Message for a value that is present but is not a string. Shared by the team and project id
 * schemas so the wording stays identical.
 */
const NOT_A_STRING_MESSAGE = 'must be a string';

/**
 * Message for a value that is present but is not a list. Shared by the environment and custom
 * environment schemas.
 */
const NOT_A_LIST_MESSAGE = 'must be a list';

/**
 * Stable Vercel team (or personal account) id, e.g. `team_…`.
 */
const VercelOwnerIdSchema = Schema.String.annotate({ message: NOT_A_STRING_MESSAGE })
  .check(
    Schema.isPattern(/^[A-Za-z0-9_]{1,64}$/, {
      message: 'must be a Vercel team ID such as team_…',
    }),
  )
  .pipe(Schema.annotateKey({ messageMissingKey: REQUIRED_MESSAGE }));

/**
 * Stable Vercel project id, e.g. `prj_…`.
 */
const VercelProjectIdSchema = Schema.String.annotate({ message: NOT_A_STRING_MESSAGE })
  .check(
    Schema.isPattern(/^prj_[A-Za-z0-9]{1,64}$/, {
      message: 'must be a Vercel project ID such as prj_…',
    }),
  )
  .pipe(Schema.annotateKey({ messageMissingKey: REQUIRED_MESSAGE }));

/**
 * Stable Vercel custom environment id, e.g. `env_…`.
 */
const VercelCustomEnvironmentIdSchema = Schema.String.annotate({
  message: 'custom environment IDs must be strings',
}).check(
  Schema.isPattern(/^env_[A-Za-z0-9]{1,64}$/, {
    message: 'custom environment IDs must look like env_…',
  }),
);

/**
 * Vercel workload claim selectors before canonicalization: the shape accepted from users, with at
 * least one environment selected.
 */
const VercelWorkloadClaimsInput = strictStruct(
  {
    /**
     * Vercel team id (`owner_id` claim); stable across renames.
     */
    owner_id: VercelOwnerIdSchema,

    /**
     * Vercel project id (`project_id` claim); stable across renames.
     */
    project_id: VercelProjectIdSchema,

    /**
     * Standard environments whose tokens are accepted.
     */
    environments: Schema.Array(
      Schema.Literals(VERCEL_ENVIRONMENTS).annotate({
        message: 'must be development, preview, or production',
      }),
    )
      .annotate({ message: NOT_A_LIST_MESSAGE })
      .pipe(Schema.annotateKey({ messageMissingKey: REQUIRED_MESSAGE })),

    /**
     * Custom environments, matched by stable `custom_environment_id`.
     */
    custom_environment_ids: Schema.optional(
      Schema.Array(VercelCustomEnvironmentIdSchema).check(
        Schema.isMaxLength(MAX_CUSTOM_ENVIRONMENT_IDS, {
          message: `must have at most ${MAX_CUSTOM_ENVIRONMENT_IDS} entries`,
        }),
      ),
    ).annotate({ message: NOT_A_LIST_MESSAGE }),
  },
  'claims must be an object',
).check(
  Schema.makeFilter((claims) =>
    claims.environments.length > 0 || (claims.custom_environment_ids?.length ?? 0) > 0
      ? undefined
      : 'Select at least one environment or custom environment.',
  ),
);

/**
 * Vercel workload claim selectors stored in `claims_json`.
 *
 * Output is canonical: environments and custom environment ids are sorted and deduplicated, and an
 * empty custom environment list is omitted, so equal selections always serialize to the same JSON.
 */
export const VercelWorkloadClaimsSchema = VercelWorkloadClaimsInput.pipe(
  Schema.decodeTo(
    Schema.Struct({
      /**
       * Canonical Vercel team or personal account identifier.
       */
      owner_id: Schema.String,

      /**
       * Canonical Vercel project identifier.
       */
      project_id: Schema.String,

      /**
       * Sorted, deduplicated list of allowed standard Vercel environments.
       */
      environments: Schema.Array(Schema.Literals(VERCEL_ENVIRONMENTS)),

      /**
       * Optional sorted, deduplicated list of allowed custom environment identifiers.
       */
      custom_environment_ids: Schema.optional(Schema.Array(Schema.String)),
    }),
    {
      decode: SchemaGetter.transform((claims) => {
        const environments = sortedUnique(claims.environments);
        const customEnvironmentIds = sortedUnique(claims.custom_environment_ids ?? []);
        if (customEnvironmentIds.length === 0) {
          return {
            owner_id: claims.owner_id,
            project_id: claims.project_id,
            environments,
          };
        }

        return {
          owner_id: claims.owner_id,
          project_id: claims.project_id,
          environments,
          custom_environment_ids: customEnvironmentIds,
        };
      }),
      encode: SchemaGetter.passthrough(),
    },
  ),
);

/**
 * Canonical Vercel workload claims.
 */
export type VercelWorkloadClaims = typeof VercelWorkloadClaimsSchema.Type;

/**
 * Vercel workload configuration schema (`{ type, claims }`).
 */
export const VercelWorkloadConfigSchema = strictStruct(
  {
    /**
     * Workload provider identifier.
     */
    type: typeLiteral('vercel'),

    /**
     * Vercel claim selectors.
     */
    claims: VercelWorkloadClaimsSchema.pipe(
      Schema.annotateKey({ messageMissingKey: 'claims is required' }),
    ),
  },
  'configuration must be an object',
);

/**
 * Decoder for `{ type, claims }` input; unknown keys are errors.
 */
const decodeVercelConfig = decodeStrictOption(VercelWorkloadConfigSchema);

/**
 * Decoder for stored claims JSON; unknown keys are errors.
 */
const decodeStoredVercelClaims = decodeStrictOption(
  Schema.fromJsonString(VercelWorkloadClaimsSchema),
);

/**
 * Vercel workload provider adapter (read-only in v1).
 *
 * Matching binds to the stable `owner_id` and `project_id` claims plus an environment allowlist;
 * custom environments match by `custom_environment_id`. Slug-based claims (`sub`, `owner`,
 * `project`) are never used.
 */
export const vercelWorkloadProvider: WorkloadProviderAdapter = {
  /**
   * Stable provider identifier stored on workload rows.
   */
  id: 'vercel',

  /**
   * Human-readable provider name.
   */
  label: 'Vercel',

  /**
   * Vercel tokens carry no branch or PR claims, so Vercel workloads are read-only in v1.
   */
  supportsPublish: false,

  /**
   * Vercel build tokens carry no `jti`; the registry derives a replay nonce instead. Replay
   * protection only stops reuse of the same token: Vercel is not single-use, as anyone holding the
   * project's OIDC token can mint further Tarlane-audience tokens, each with a fresh nonce.
   */
  requiresJwtId: false,

  /**
   * Whether the issuer is Vercel's global or a team issuer.
   */
  matchesIssuer: (issuer) => VERCEL_ISSUER_PATTERN.test(issuer),

  /**
   * OpenID discovery URL for a Vercel issuer.
   */
  discoveryUrl: (issuer) =>
    VERCEL_ISSUER_PATTERN.test(issuer) ? `${issuer}/.well-known/openid-configuration` : null,

  /**
   * Only the issuer's own JWKS or the global JWKS, which pins the host to `oidc.vercel.com`.
   */
  allowsJwksUri: (issuer, jwksUri) =>
    VERCEL_ISSUER_PATTERN.test(issuer) &&
    (jwksUri === `${issuer}/.well-known/jwks` || jwksUri === VERCEL_GLOBAL_JWKS_URI),

  /**
   * Every Vercel issuer shares the global signing keys, so tokens are always verified against the
   * global JWKS without per-team discovery.
   */
  pinnedJwksUri: (issuer) => (VERCEL_ISSUER_PATTERN.test(issuer) ? VERCEL_GLOBAL_JWKS_URI : null),

  /**
   * Strict `{ type, claims }` schema for workload input.
   */
  configSchema: VercelWorkloadConfigSchema,

  /**
   * First validation problem for `{ type, claims }` input, or null when valid.
   */
  describeConfigProblem: (input) => firstProblem(VercelWorkloadConfigSchema, input),

  /**
   * Validates input and returns canonical claims with the immutable ids.
   */
  normalizeConfig(input) {
    const parsed = decodeVercelConfig(input);
    if (Option.isNone(parsed)) {
      return null;
    }

    const claims = parsed.value.claims;
    return {
      provider: 'vercel',
      claimsJson: JSON.stringify(claims),
      claims,
      subjectOwnerLabel: null,
      subjectLabel: null,
      subjectOwnerId: claims.owner_id,
      subjectId: claims.project_id,
    } satisfies NormalizedWorkloadConfig;
  },

  /**
   * Reads `owner_id` and `project_id` from a Vercel token.
   */
  identityKeyFromToken(token) {
    if (!VERCEL_ISSUER_PATTERN.test(token.issuer)) {
      return null;
    }

    const subjectOwnerId = nonEmptyString(token.claims.owner_id);
    const subjectId = nonEmptyString(token.claims.project_id);
    return subjectOwnerId === null || subjectId === null ? null : { subjectOwnerId, subjectId };
  },

  /**
   * Checks issuer, audience, stable ids, and the environment allowlist.
   */
  matches(workload, token) {
    if (workload.provider !== 'vercel' || !VERCEL_ISSUER_PATTERN.test(token.issuer)) {
      return false;
    }

    if (
      !optionalAudienceMatches(token.audience, workload.audience) ||
      hasVercelDefaultAudience(token.audience)
    ) {
      return false;
    }

    const claims = parseStoredClaims(workload.claimsJson);
    if (
      claims === null ||
      workload.subjectOwnerId !== claims.owner_id ||
      workload.subjectId !== claims.project_id
    ) {
      return false;
    }

    return (
      token.claims.owner_id === claims.owner_id &&
      token.claims.project_id === claims.project_id &&
      environmentMatches(claims, token.claims)
    );
  },

  /**
   * Display-only session metadata: `<team slug>/<project name>` and the environment.
   */
  sessionMetadata(token) {
    const owner = nonEmptyString(token.claims.owner) ?? nonEmptyString(token.claims.owner_id) ?? '';
    const project =
      nonEmptyString(token.claims.project) ?? nonEmptyString(token.claims.project_id) ?? '';
    return {
      repository: `${owner}/${project}`,
      ref: null,
      sha: null,
      runId: null,
      runAttempt: null,
      workflowRef: null,
      environment: nonEmptyString(token.claims.environment),
    };
  },

  /**
   * Returns audit-safe provider metadata for exchange events.
   */
  auditMetadata(token): WorkloadAuditMetadata {
    return { provider: 'vercel', issuer: token.issuer, hasJti: token.jwtId !== null };
  },
};

/**
 * A token from a custom environment must name an allowed custom environment id; any other token
 * must come from an allowed standard environment.
 */
function environmentMatches(configured: VercelWorkloadClaims, claims: OidcClaims): boolean {
  const customEnvironmentId = claims.custom_environment_id;
  if (customEnvironmentId !== undefined && customEnvironmentId !== null) {
    return (
      typeof customEnvironmentId === 'string' &&
      (configured.custom_environment_ids ?? []).some((allowed) => allowed === customEnvironmentId)
    );
  }

  const environment = claims.environment;
  return (
    typeof environment === 'string' &&
    configured.environments.some((allowed) => allowed === environment)
  );
}

/**
 * Whether any audience value is Vercel's default `https://vercel.com/<team slug>` (or the bare
 * `https://vercel.com`).
 */
export function hasVercelDefaultAudience(audience: string | ReadonlyArray<string>): boolean {
  const values = typeof audience === 'string' ? [audience] : audience;
  return values.some(
    (value) =>
      typeof value === 'string' &&
      (value === 'https://vercel.com' || value.startsWith(VERCEL_DEFAULT_AUDIENCE_PREFIX)),
  );
}

/**
 * Parses stored claims JSON with the strict claim schema, or null when invalid.
 */
function parseStoredClaims(claimsJson: string): VercelWorkloadClaims | null {
  return Option.getOrNull(decodeStoredVercelClaims(claimsJson));
}

/**
 * Sorts strings by code unit and removes duplicates.
 */
function sortedUnique<T extends string>(values: ReadonlyArray<T>): Array<T> {
  return sort(
    [...new Set(values)],
    Order.mapInput(Order.String, (value: T) => value),
  );
}

/**
 * Reads a non-empty string claim.
 */
function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

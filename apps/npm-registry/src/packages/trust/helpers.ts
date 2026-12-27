import type {
  NormalizedWorkloadConfig,
  NpmGrantActions,
  TrustedPublisherPermission,
} from '@tarlane/trusted-publishing';
import type { Schema } from 'effect';

import { npmWorkloadGrants, packages, workloads } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import {
  canonicalizeWorkloadClaims,
  ciSelectorProblem,
  getProviderAdapter,
  getWorkloadProviderAdapter,
  grantActionsFromNpmPermissions,
  isStrictlyValid,
  normalizeTrustedPublisherPermissions,
} from '@tarlane/trusted-publishing';
import { resolveTrustedPublisherIdentity } from '@tarlane/trusted-publishing/effect';
import { Effect, Option, Predicate } from 'effect';

import { RegistryConfig } from '../../runtime/config.ts';
import { RegistryError } from '../../runtime/errors.ts';
import { asJsonRecord, isJsonRecord, parseJsonValue } from '../../runtime/json.ts';

export {
  assertCapacity,
  capacityFailure,
  grantAuditRow,
  grantCapacityGuard,
  invalidConfig,
  trustChanged,
  trustDisabled,
  trustExists,
  workloadAuditRow,
} from './audit.ts';

/**
 * Most `isForeignKeyViolation` follows wrapped causes before it gives up, so a cyclic or very deep
 * cause chain cannot loop forever.
 */
const MAX_CAUSE_DEPTH = 10;

/**
 * Providers `npm trust` can configure. Vercel has no npm representation.
 */
const NPM_TRUST_PROVIDERS: ReadonlySet<string> = new Set(['github', 'gitlab', 'circleci']);

/**
 * Validated `npm trust` configuration.
 */
export type TrustConfig = NormalizedWorkloadConfig & {
  /**
   * Npm permissions, normalized and non-empty.
   */
  permissions: Array<TrustedPublisherPermission>;

  /**
   * Grant action flags for the permissions.
   */
  actions: NpmGrantActions;
};

/**
 * Existing workload that carries a configuration's identity.
 */
export type ExistingWorkload = Pick<
  typeof workloads.Type,
  | 'id'
  | 'name'
  | 'enabled'
  | 'authVersion'
  | 'provider'
  | 'claimsJson'
  | 'audience'
  | 'subjectOwnerId'
  | 'subjectId'
>;

/**
 * Existing grant of a workload on the package.
 */
export type ExistingGrant = {
  /**
   * Grant id.
   */
  id: string;

  /**
   * Current permission.
   */
  permission: 'read' | 'publish';

  /**
   * Current direct publish flag.
   */
  allowPublish: number;

  /**
   * Current staged publish flag.
   */
  allowStage: number;

  /**
   * Current dist-tag flag.
   */
  allowDistTag: number;
};

/**
 * Immutable owner and subject ids of a workload's provider identity.
 */
export type ResolvedIdentity = {
  /**
   * Immutable owner id.
   */
  subjectOwnerId: string;

  /**
   * Immutable subject (repository or project) id.
   */
  subjectId: string;
};

/**
 * What one configuration of a create request will do.
 */
export type TrustPlan = {
  /**
   * Validated configuration.
   */
  config: TrustConfig;

  /**
   * Workload to reuse, or null to create one.
   */
  workload: ExistingWorkload | null;

  /**
   * Grant to upgrade, or null to insert one.
   */
  grant: ExistingGrant | null;

  /**
   * Current immutable provider ids, resolved before any write.
   */
  identity: ResolvedIdentity;
};

/**
 * Validates one `npm trust` configuration with its workload provider adapter.
 */
export function normalizeTrustConfig(input: unknown): TrustConfig | null {
  const record = asJsonRecord(input);
  if (typeof record.type !== 'string' || !NPM_TRUST_PROVIDERS.has(record.type)) {
    return null;
  }

  // Validate npm's complete configuration first: an unknown top-level key (a
  // misspelled `permissions`, say) must reject instead of being dropped and
  // silently receiving the default publish permissions.
  const schema = getProviderAdapter(record.type)?.configCreateSchema;
  if (schema === undefined || !isStrictlyValid(schema, input)) {
    return null;
  }

  // Workload adapters accept exactly `{ type, claims }`; permissions map to grant flags.
  const normalized =
    getWorkloadProviderAdapter(record.type)?.normalizeConfig({
      type: record.type,
      claims: record.claims,
    }) ?? null;
  const permissions = normalizeTrustedPublisherPermissions(record.permissions);
  if (normalized === null || ciSelectorProblem(normalized) !== null || permissions.length === 0) {
    return null;
  }

  return { ...normalized, permissions, actions: grantActionsFromNpmPermissions(permissions) };
}

/**
 * Finds the workload carrying a configuration's identity for the current audience and the given
 * current immutable ids, comparing canonical claims so rows stored before canonicalization
 * (migrated CircleCI context lists) still match.
 */
export const findWorkloadByIdentity = Effect.fnUntraced(function* (
  config: TrustConfig,
  audience: string,
  identity: ResolvedIdentity,
) {
  const database = yield* Database;
  const rows = yield* database.query('trust.findWorkload', (db) =>
    Sql.rows(
      {
        id: workloads.fields.id,
        name: workloads.fields.name,
        enabled: workloads.fields.enabled,
        authVersion: workloads.fields.authVersion,
        provider: workloads.fields.provider,
        claimsJson: workloads.fields.claimsJson,
        audience: workloads.fields.audience,
        subjectOwnerId: workloads.fields.subjectOwnerId,
        subjectId: workloads.fields.subjectId,
      },
      db`SELECT "workloads"."id",
  "workloads"."name",
  "workloads"."enabled",
  "workloads"."auth_version" AS "authVersion",
  "workloads"."provider",
  "workloads"."claims_json" AS "claimsJson",
  "workloads"."audience",
  "workloads"."subject_owner_id" AS "subjectOwnerId",
  "workloads"."subject_id" AS "subjectId"
FROM "workloads"
WHERE (("workloads"."provider" = ${config.provider}) AND ("workloads"."audience" = ${audience}) AND ("workloads"."subject_owner_id" = ${identity.subjectOwnerId}) AND ("workloads"."subject_id" = ${identity.subjectId}))
ORDER BY "workloads"."created_at" ASC, "workloads"."id" ASC`,
    ),
  );
  const matches = rows.filter(
    (row) =>
      row.claimsJson === config.claimsJson ||
      canonicalClaimsJson(row.provider, row.claimsJson) === config.claimsJson,
  );
  const match = matches.find((row) => row.enabled === 1) ?? matches[0];
  return match ?? null;
});

/**
 * Canonical claims JSON of a stored row, or null when the stored claims fail validation.
 */
function canonicalClaimsJson(provider: string, claimsJson: string): string | null {
  const parsed = parseJsonValue(claimsJson);
  if (parsed === undefined) {
    return null;
  }

  return canonicalizeWorkloadClaims(provider, parsed)?.claimsJson ?? null;
}

/**
 * Loads a workload's grant on a package, if any.
 */
export const findPackageGrant = Effect.fnUntraced(function* (
  workloadId: string,
  packageName: string,
) {
  const database = yield* Database;
  const grant = yield* database.query('trust.findGrant', (db) =>
    Sql.first(
      {
        id: npmWorkloadGrants.fields.id,
        permission: npmWorkloadGrants.fields.permission,
        allowPublish: npmWorkloadGrants.fields.allowPublish,
        allowStage: npmWorkloadGrants.fields.allowStage,
        allowDistTag: npmWorkloadGrants.fields.allowDistTag,
      },
      db`SELECT "npm_workload_grants"."id",
  "npm_workload_grants"."permission",
  "npm_workload_grants"."allow_publish" AS "allowPublish",
  "npm_workload_grants"."allow_stage" AS "allowStage",
  "npm_workload_grants"."allow_dist_tag" AS "allowDistTag"
FROM "npm_workload_grants"
WHERE (("npm_workload_grants"."workload_id" = ${workloadId}) AND ("npm_workload_grants"."package_name" = ${packageName})) LIMIT ${1}`,
    ),
  );
  return grant ?? null;
});

/**
 * Resolves immutable owner and subject ids: from the claims for CircleCI, from the provider's
 * public API for GitHub and GitLab.
 */
export const resolveIdentity = Effect.fnUntraced(function* (config: TrustConfig) {
  if (config.provider !== 'github' && config.provider !== 'gitlab') {
    if (config.subjectId === null || config.subjectOwnerId === null) {
      return yield* RegistryError.create(
        400,
        'trust_invalid',
        'repository could not be resolved',
        'E_TRUST_INVALID',
      );
    }

    return { subjectOwnerId: config.subjectOwnerId, subjectId: config.subjectId };
  }

  const claims = isJsonRecord(config.claims) ? config.claims : {};
  const settings = yield* RegistryConfig;
  const tokens: Parameters<typeof resolveTrustedPublisherIdentity>[1] = {
    githubToken: Option.getOrUndefined(settings.trustedPublishingGithubToken),
    gitlabToken: Option.getOrUndefined(settings.trustedPublishingGitlabToken),
  };
  const resolved = yield* resolveProviderRepository(config.provider, claims, tokens).pipe(
    Effect.catchTag('TrustedPublisherIdentityUnresolved', (error) =>
      RegistryError.create(400, 'trust_invalid', error.message, 'E_TRUST_INVALID'),
    ),
  );
  return { subjectOwnerId: resolved.repositoryOwnerId, subjectId: resolved.repositoryId };
});

/**
 * Dispatches GitHub or GitLab repository identity resolution after checking the expected claim
 * string field without type assertions.
 */
function resolveProviderRepository(
  provider: 'github' | 'gitlab',
  claims: Record<string, Schema.Json>,
  tokens: Parameters<typeof resolveTrustedPublisherIdentity>[1],
) {
  if (provider === 'github') {
    const repository = typeof claims.repository === 'string' ? claims.repository : '';
    return resolveTrustedPublisherIdentity({ provider: 'github', claims: { repository } }, tokens);
  }

  const projectPath = typeof claims.project_path === 'string' ? claims.project_path : '';
  return resolveTrustedPublisherIdentity(
    { provider: 'gitlab', claims: { project_path: projectPath } },
    tokens,
  );
}

/**
 * Whether a database failure is a foreign key violation, which a write batch hits when a workload
 * it reuses was deleted after planning.
 */
export function isForeignKeyViolation(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && Predicate.isError(current); depth += 1) {
    if (current.message.toLowerCase().includes('foreign key constraint')) {
      return true;
    }

    current = current.cause;
  }

  return false;
}

/**
 * Fails with npm's not-found error unless the package exists locally.
 */
export const requirePackage = Effect.fnUntraced(function* (packageName: string) {
  const database = yield* Database;
  const row = yield* database.query('trust.package', (db) =>
    Sql.first(
      { name: packages.fields.name },
      db`SELECT "npm_packages"."name"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageName} LIMIT ${1}`,
    ),
  );
  if (row === undefined) {
    return yield* RegistryError.notFound('package not found');
  }

  return undefined;
});

/**
 * Reads a grant row's action flags.
 */
export function grantActions(row: {
  allowPublish: number;
  allowStage: number;
  allowDistTag: number;
}): NpmGrantActions {
  return {
    allowPublish: row.allowPublish === 1,
    allowStage: row.allowStage === 1,
    allowDistTag: row.allowDistTag === 1,
  };
}

/**
 * Whether two sets of grant actions are equal.
 */
export function sameActions(left: NpmGrantActions, right: NpmGrantActions): boolean {
  return (
    left.allowPublish === right.allowPublish &&
    left.allowStage === right.allowStage &&
    left.allowDistTag === right.allowDistTag
  );
}

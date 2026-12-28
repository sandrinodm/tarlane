import type { RoleSubject } from '@/server/services/publish-grants.service.ts';
import type { WorkloadGrantActions } from '@/server/services/workloads.service.ts';
import type { WorkloadPermission, WorkloadProvider } from '@tarlane/db';

import { db } from '@/server/runtime/db.server.ts';
import {
  publishGrantPermissionMessage,
  PublishGrants,
  scopeOfPackageName,
} from '@/server/services/publish-grants.service.ts';
import { invalidWorkloadInput, WorkloadError } from '@/server/services/workloads.service.ts';
import { organizations, workloadPermissions } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import {
  DEFAULT_PUBLISH_GRANT_ACTIONS,
  getWorkloadProviderAdapter,
  MAX_GRANTS_PER_WORKLOAD,
  MAX_PUBLISH_GRANTS_PER_PACKAGE,
} from '@tarlane/trusted-publishing';
import { Effect, Schema } from 'effect';

// Shared with `npm trust` in the registry so both enforce the same limits.
export { MAX_GRANTS_PER_WORKLOAD, MAX_PUBLISH_GRANTS_PER_PACKAGE };

/**
 * Most targets `getWorkloadGrantTargets` returns.
 */
export const WORKLOAD_GRANT_TARGET_LIMIT = 50;

/**
 * Message shown when a request names both or neither of a package and an organization.
 */
const AMBIGUOUS_TARGET_MESSAGE = 'Choose either a package or an organization.';

/**
 * Action flags stored on read grants.
 */
const NO_ACTIONS: WorkloadGrantActions = {
  /**
   * Read grants never publish.
   */
  allowPublish: false,

  /**
   * Read grants never stage.
   */
  allowStage: false,

  /**
   * Read grants never change dist-tags.
   */
  allowDistTag: false,
};

/**
 * Trimmed string with at least one character, as `z.string().trim().min(1)` accepted.
 */
const TrimmedNonEmpty = Schema.Trim.check(Schema.isMinLength(1));

/**
 * Rejects a request that does not name exactly one package or organization target.
 */
const exactlyOneTarget = Schema.makeFilter<{
  readonly packageName?: string | null | undefined;
  readonly organizationId?: string | null | undefined;
}>((value) => {
  const hasPackage = value.packageName !== null && value.packageName !== undefined;
  const hasOrganization = value.organizationId !== null && value.organizationId !== undefined;
  return hasPackage !== hasOrganization ? undefined : AMBIGUOUS_TARGET_MESSAGE;
});

/**
 * Request schema for npm action flags.
 */
const ActionsSchema = Schema.Struct({
  /**
   * Whether the workload may publish package versions.
   */
  allowPublish: Schema.Boolean,

  /**
   * Whether the workload may stage package versions.
   */
  allowStage: Schema.Boolean,

  /**
   * Whether the workload may modify dist-tags.
   */
  allowDistTag: Schema.Boolean,
});

/**
 * Request schema for naming exactly one package or organization target.
 */
export const GrantTargetSchema = Schema.Struct({
  /**
   * Direct npm package target, or null/omitted for organization grants.
   */
  packageName: Schema.optional(Schema.NullOr(TrimmedNonEmpty)),

  /**
   * Target organization id, or null/omitted for package grants.
   */
  organizationId: Schema.optional(Schema.NullOr(TrimmedNonEmpty)),
}).check(exactlyOneTarget);

/**
 * Longest search text accepted when looking for grant targets, in characters.
 */
const MAX_GRANT_TARGET_QUERY_LENGTH = 100;

/**
 * Request schema for searching grant targets.
 */
export const GrantTargetSearchSchema = Schema.Struct({
  /**
   * Optional substring query used to filter grant target candidates.
   */
  query: Schema.optional(
    Schema.NullOr(Schema.Trim.check(Schema.isMaxLength(MAX_GRANT_TARGET_QUERY_LENGTH))),
  ),
});

/**
 * Request schema for listing grants that cover a package.
 */
export const PackageGrantsSchema = Schema.Struct({
  /**
   * Exact npm package name.
   */
  packageName: TrimmedNonEmpty,
});

/**
 * Request schema for listing grants of an organization.
 */
export const OrganizationGrantsSchema = Schema.Struct({
  /**
   * Internal organization id.
   */
  organizationId: TrimmedNonEmpty,
});

/**
 * Request schema for listing grants of a workload.
 */
export const WorkloadGrantsSchema = Schema.Struct({
  /**
   * Workload identifier.
   */
  workloadId: TrimmedNonEmpty,
});

/**
 * Request schema for creating a grant on exactly one target.
 */
export const CreateGrantSchema = Schema.Struct({
  /**
   * Workload identifier receiving the grant.
   */
  workloadId: TrimmedNonEmpty,

  /**
   * Direct npm package target, or null/omitted for organization grants.
   */
  packageName: Schema.optional(Schema.NullOr(TrimmedNonEmpty)),

  /**
   * Target organization id, or null/omitted for package grants.
   */
  organizationId: Schema.optional(Schema.NullOr(TrimmedNonEmpty)),

  /**
   * Permission level granted to the workload.
   */
  permission: Schema.Literals(workloadPermissions),

  /**
   * Optional granular npm publish actions for publish grants.
   */
  actions: Schema.optional(ActionsSchema),
}).check(exactlyOneTarget);

/**
 * Request schema for changing a grant.
 */
export const UpdateGrantSchema = Schema.Struct({
  /**
   * Grant identifier.
   */
  grantId: TrimmedNonEmpty,

  /**
   * Updated permission level.
   */
  permission: Schema.Literals(workloadPermissions),

  /**
   * Optional granular npm publish actions for publish grants.
   */
  actions: Schema.optional(ActionsSchema),
});

/**
 * Request schema for deleting a grant.
 */
export const DeleteGrantSchema = Schema.Struct({
  /**
   * Grant identifier.
   */
  grantId: TrimmedNonEmpty,
});

/**
 * Resolved grant target with the organization details the rules need.
 */
export type ResolvedTarget = {
  /**
   * Package covered by a direct package grant; null for organization grants.
   */
  packageName: string | null;

  /**
   * Organization covered by an organization grant; null for package grants.
   */
  organizationId: string | null;

  /**
   * Npm scope of the covered organization; null for package grants or unknown organizations.
   */
  organizationScope: string | null;

  /**
   * Whether the covered organization is archived.
   */
  organizationArchived: boolean;
};

/**
 * Resolves a validated target input, adding the organization scope and archive status when it
 * exists (including for direct package targets under an archived organization scope).
 */
export const resolveTarget = Effect.fn('workloadGrants.resolveTarget')(function* (input: {
  readonly packageName?: string | null | undefined;
  readonly organizationId?: string | null | undefined;
}) {
  const packageName = input.packageName ?? null;
  const organizationId = input.organizationId ?? null;
  const organization =
    organizationId === null
      ? undefined
      : yield* db('organizations.findScope', (client) =>
          Sql.first(
            {
              scope: organizations.fields.scope,
              status: organizations.fields.status,
            },
            client`SELECT "npm_organizations"."scope", "npm_organizations"."status"
FROM "npm_organizations"
WHERE "npm_organizations"."id" = ${organizationId}`,
          ),
        );
  let organizationArchived = organization?.status === 'archived';
  if (organization === undefined && packageName !== null) {
    const scope = scopeOfPackageName(packageName);
    if (scope !== null) {
      const scopedOrg = yield* db('organizations.findStatusByScope', (client) =>
        Sql.first(
          { status: organizations.fields.status },
          client`SELECT "npm_organizations"."status"
FROM "npm_organizations"
WHERE "npm_organizations"."scope" = ${scope}`,
        ),
      );
      organizationArchived = scopedOrg?.status === 'archived';
    }
  }

  return {
    packageName,
    organizationId,
    organizationScope: organization?.scope ?? null,
    organizationArchived,
  } satisfies ResolvedTarget;
});

/**
 * Fails unless the actor may manage access on the target (same rule as member grants).
 */
export const assertCanManageTarget = Effect.fn('workloadGrants.assertCanManageTarget')(function* (
  actor: RoleSubject,
  target: { readonly packageName: string | null; readonly organizationScope: string | null },
) {
  const allowed = yield* (yield* PublishGrants).canManageNpmTarget(actor, target);
  if (!allowed) {
    return yield* new WorkloadError({
      reason: 'permission',
      message: publishGrantPermissionMessage(
        target.packageName === null ? 'organization' : 'package',
      ),
    });
  }

  return undefined;
});

/**
 * Resolves the npm actions a grant stores and validates them for the workload's provider.
 */
export const resolveActions = Effect.fnUntraced(function* (
  provider: WorkloadProvider,
  permission: WorkloadPermission,
  actions: WorkloadGrantActions | undefined,
) {
  if (permission === 'read') {
    return NO_ACTIONS;
  }

  const adapter = getWorkloadProviderAdapter(provider);
  if (adapter?.supportsPublish !== true) {
    const label = adapter?.label ?? 'These';
    return yield* invalidWorkloadInput(`${label} workloads can only receive read access.`);
  }

  const resolved = actions ?? { ...DEFAULT_PUBLISH_GRANT_ACTIONS };
  if (!resolved.allowPublish && !resolved.allowStage && !resolved.allowDistTag) {
    return yield* invalidWorkloadInput('Choose at least one npm permission for publish access.');
  }

  return resolved;
});

/**
 * Whether two sets of action flags are equal.
 */
export function sameActions(left: WorkloadGrantActions, right: WorkloadGrantActions): boolean {
  return (
    left.allowPublish === right.allowPublish &&
    left.allowStage === right.allowStage &&
    left.allowDistTag === right.allowDistTag
  );
}

/**
 * Fails when a package already has the most direct publish grants allowed.
 */
export const assertPublishGrantCapacity = Effect.fn('workloadGrants.assertPublishGrantCapacity')(
  function* (packageName: string) {
    const row = yield* db('workloadGrants.countPublishForPackage', (client) =>
      Sql.first(
        { total: Schema.Number },
        client`SELECT count(*) AS "total"
FROM "npm_workload_grants"
WHERE (("npm_workload_grants"."package_name" = ${packageName}) AND ("npm_workload_grants"."permission" = ${'publish'}))`,
      ),
    );
    if ((row?.total ?? 0) >= MAX_PUBLISH_GRANTS_PER_PACKAGE) {
      return yield* new WorkloadError({
        reason: 'limit',
        message:
          `A package can have at most ${MAX_PUBLISH_GRANTS_PER_PACKAGE} workloads with ` +
          'publish access, including disabled workloads.',
      });
    }

    return undefined;
  },
);

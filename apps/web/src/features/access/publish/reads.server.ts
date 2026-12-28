import { requireAdminOrSelf } from '@/server/auth/roles.server.ts';
import { decodeInput } from '@/server/runtime/bridge.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { PublishGrants, scopeOfPackageName } from '@/server/services/publish-grants.service.ts';
import { organizations, packageRoles, packages, publishGrants, users } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Schema } from 'effect';

import type { MyPublishGrants, PublishAccessPermissions, PublishGrantCandidate } from './model.ts';

import {
  assertCanManageGrants,
  resolveTarget,
  selectGrants,
  setPrivateNoStore,
} from './queries.server.ts';

/**
 * Request schema for a package role.
 */
const RoleSchema = Schema.Literals(packageRoles);

/**
 * Trimmed string with at least one character, as `z.string().trim().min(1)` accepted.
 */
const TrimmedNonEmpty = Schema.Trim.check(Schema.isMinLength(1));

/**
 * Message shown when a request names both or neither of a package and an organization.
 */
const AMBIGUOUS_TARGET_MESSAGE = 'Choose either a package or an organization.';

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
 * Request schema for listing grants held by a user.
 */
export const UserGrantsSchema = Schema.Struct({
  /**
   * Internal user id.
   */
  userId: TrimmedNonEmpty,
});

/**
 * Request schema for creating a grant on exactly one target.
 */
export const CreateGrantSchema = Schema.Struct({
  /**
   * Recipient member user id.
   */
  userId: TrimmedNonEmpty,

  /**
   * Direct npm package target, or null/omitted for organization grants.
   */
  packageName: Schema.optional(Schema.NullOr(TrimmedNonEmpty)),

  /**
   * Target organization id, or null/omitted for package grants.
   */
  organizationId: Schema.optional(Schema.NullOr(TrimmedNonEmpty)),

  /**
   * Package role granted to the recipient.
   */
  role: RoleSchema.pipe(Schema.withDecodingDefaultType(Effect.succeed('maintainer' as const))),
}).check(exactlyOneTarget);

/**
 * Request schema for changing the role of a grant.
 */
export const UpdateGrantRoleSchema = Schema.Struct({
  /**
   * Grant identifier.
   */
  grantId: TrimmedNonEmpty,

  /**
   * New role for the grant.
   */
  role: RoleSchema,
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
 * Lists the members who can publish a package, directly or through its organization.
 *
 * Guarded by the signed-in user check, which runs after the input is decoded and before the
 * response header is set or any query runs.
 */
export const getPackagePublishGrantsHandler = Effect.fn(
  'publishGrants.getPackagePublishGrantsHandler',
)(function* (input: unknown) {
  const data = yield* decodeInput(PackageGrantsSchema)(input);
  yield* (yield* CurrentUser).required;
  yield* setPrivateNoStore;
  const scope = scopeOfPackageName(data.packageName);
  const organization =
    scope === null
      ? undefined
      : yield* db('organizations.findByScope', (client) =>
          Sql.first(
            { id: organizations.fields.id },
            client`SELECT "npm_organizations"."id"
FROM "npm_organizations"
WHERE "npm_organizations"."scope" = ${scope}`,
          ),
        );
  const condition =
    organization === undefined
      ? sql`"npm_publish_grants"."package_name" = ${data.packageName}`
      : Sql.or(
          sql`"npm_publish_grants"."package_name" = ${data.packageName}`,
          sql`"npm_publish_grants"."organization_id" = ${organization.id}`,
        );

  return yield* db('publishGrants.listForPackage', (client) =>
    selectGrants(
      client,
      sql`WHERE ${condition} ORDER BY "users"."email" ASC, "npm_publish_grants"."id" ASC`,
    ),
  );
});

/**
 * Lists the members holding an organization grant.
 *
 * Guarded by the signed-in user check, which runs after the input is decoded and before the
 * response header is set or any query runs.
 */
export const getOrganizationPublishGrantsHandler = Effect.fn(
  'publishGrants.getOrganizationPublishGrantsHandler',
)(function* (input: unknown) {
  const data = yield* decodeInput(OrganizationGrantsSchema)(input);
  yield* (yield* CurrentUser).required;
  yield* setPrivateNoStore;

  return yield* db('publishGrants.listForOrganization', (client) =>
    selectGrants(
      client,
      sql`WHERE "npm_publish_grants"."organization_id" = ${data.organizationId} ORDER BY "users"."email" ASC, "npm_publish_grants"."id" ASC`,
    ),
  );
});

/**
 * Lists the grants held by one user; administrators or the user themselves.
 *
 * Guarded by the signed-in user check and then the administrator-or-self check, both before the
 * response header is set or any query runs.
 */
export const getUserPublishGrantsHandler = Effect.fn('publishGrants.getUserPublishGrantsHandler')(
  function* (input: unknown) {
    const data = yield* decodeInput(UserGrantsSchema)(input);
    const viewer = yield* (yield* CurrentUser).required;
    yield* requireAdminOrSelf(viewer, data.userId);
    yield* setPrivateNoStore;

    return yield* db('publishGrants.listForUser', (client) =>
      selectGrants(
        client,
        sql`WHERE "npm_publish_grants"."user_id" = ${data.userId} ORDER BY "npm_publish_grants"."package_name" ASC, "npm_organizations"."scope" ASC, "npm_publish_grants"."id" ASC`,
      ),
    );
  },
);

/**
 * Whether a package belongs to a granted organization, either by its organization id or by its npm
 * scope. A scope match ignores case.
 */
function isInGrantedOrganization(
  row: { readonly organizationId: string | null; readonly scope: string | null },
  organizationIds: ReadonlyArray<string>,
  scopes: ReadonlySet<string>,
): boolean {
  const ownedById = row.organizationId !== null && organizationIds.includes(row.organizationId);
  const ownedByScope = row.scope !== null && scopes.has(row.scope.toLowerCase());
  return ownedById || ownedByScope;
}

/**
 * Compares two strings using standard code-unit order for stable sorting.
 */
function compareStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }

  return left > right ? 1 : 0;
}

/**
 * Loads the publish access of the signed-in user.
 *
 * Guarded by the signed-in user check, which runs before the response header is set or any query
 * runs.
 */
export const getMyPublishGrantsHandler = Effect.fn('publishGrants.getMyPublishGrantsHandler')(
  function* () {
    const viewer = yield* (yield* CurrentUser).required;
    yield* setPrivateNoStore;
    const rows = yield* db('publishGrants.listForUser', (client) =>
      selectGrants(client, sql`WHERE "npm_publish_grants"."user_id" = ${viewer.id}`),
    );
    const directPackages = rows.flatMap((row) =>
      row.packageName === null ? [] : [row.packageName],
    );
    // Grants on archived organizations authorize nothing.
    const grantedOrganizations = rows.flatMap((row) =>
      row.organizationStatus !== 'active' ||
      row.organizationId === null ||
      row.organizationScope === null ||
      row.organizationName === null
        ? []
        : [
            {
              id: row.organizationId,
              scope: row.organizationScope,
              displayName: row.organizationName,
            },
          ],
    );
    const organizationIds = grantedOrganizations.map((organization) => organization.id);
    // The id list and the scope list are bound together, so each statement carries two parameters
    // per organization.
    const scopedPackages = (yield* Effect.forEach(
      Sql.chunk(grantedOrganizations, Sql.rowsPerStatement(2)),
      (chunk) =>
        db('packages.listForGrantedOrganizations', (client) =>
          Sql.rows(
            {
              name: packages.fields.name,
              organizationId: packages.fields.organizationId,
              scope: packages.fields.scope,
            },
            client`SELECT "npm_packages"."name", "npm_packages"."organization_id" AS "organizationId", "npm_packages"."scope"
FROM "npm_packages"
WHERE (("npm_packages"."organization_id" IN ${Sql.list(chunk.map((organization) => organization.id))}) OR (lower("npm_packages"."scope") IN ${Sql.list(chunk.map((organization) => organization.scope.toLowerCase()))}))`,
          ),
        ),
      { concurrency: 1 },
    )).flat();
    const scopes = new Set(grantedOrganizations.map((organization) => organization.scope));
    const covered = new Set(directPackages);
    for (const row of scopedPackages) {
      if (isInGrantedOrganization(row, organizationIds, scopes)) {
        covered.add(row.name);
      }
    }

    return {
      packages: directPackages.toSorted(compareStrings),
      organizations: grantedOrganizations.toSorted((left, right) =>
        left.scope.localeCompare(right.scope),
      ),
      coveredPackages: [...covered].toSorted(compareStrings),
    } satisfies MyPublishGrants;
  },
);

/**
 * Loads what the signed-in user may change in the access list of a package or organization.
 *
 * Guarded by the signed-in user check, which runs after the input is decoded and before the
 * response header is set or any query runs.
 */
export const getPublishAccessPermissionsHandler = Effect.fn(
  'publishGrants.getPublishAccessPermissionsHandler',
)(function* (input: unknown) {
  const data = yield* decodeInput(GrantTargetSchema)(input);
  const viewer = yield* (yield* CurrentUser).required;
  yield* setPrivateNoStore;
  const grants = yield* PublishGrants;
  const target = yield* resolveTarget(data);
  const canManageTarget = yield* grants.canManageNpmTarget(viewer, target);
  if (target.packageName === null) {
    return {
      canManageGrants: canManageTarget,
      canManageOrganizationGrants: canManageTarget,
    } satisfies PublishAccessPermissions;
  }

  const scope = scopeOfPackageName(target.packageName);
  const canManageOrganization =
    viewer.role === 'admin' ||
    (scope !== null && (yield* grants.getOrganizationGrantRole(viewer.id, scope)) === 'owner');
  return {
    canManageGrants: canManageTarget,
    canManageOrganizationGrants: canManageOrganization,
  } satisfies PublishAccessPermissions;
});

/**
 * Lists members who can still be granted access to a package or organization.
 *
 * Only users who may manage the target's access can ask.
 *
 * Guarded by the signed-in user check and then the grant management check (which reads the target
 * and the viewer's grants), both before the response header is set and before the member lists are
 * read.
 */
export const getPublishGrantCandidatesHandler = Effect.fn(
  'publishGrants.getPublishGrantCandidatesHandler',
)(function* (input: unknown) {
  const data = yield* decodeInput(GrantTargetSchema)(input);
  const viewer = yield* (yield* CurrentUser).required;
  const target = yield* resolveTarget(data);
  yield* assertCanManageGrants(viewer, target);
  yield* setPrivateNoStore;
  const granted = yield* db('publishGrants.listGranted', (client) =>
    Sql.rows(
      { userId: publishGrants.fields.userId },
      client`SELECT "npm_publish_grants"."user_id" AS "userId"
FROM "npm_publish_grants"
WHERE ${
        target.packageName === null
          ? sql`"npm_publish_grants"."organization_id" = ${target.organizationId ?? ''}`
          : sql`"npm_publish_grants"."package_name" = ${target.packageName}`
      }`,
    ),
  );
  const taken = new Set(granted.map((row) => row.userId));
  const members = yield* db('users.listMembers', (client) =>
    Sql.rows(
      {
        id: users.fields.id,
        email: users.fields.email,
        displayName: users.fields.displayName,
      },
      client`SELECT "users"."id", "users"."email", "users"."display_name" AS "displayName"
FROM "users"
WHERE "users"."role" = ${'member'}
ORDER BY "users"."email" ASC`,
    ),
  );
  // Non-administrators cannot grant access to themselves, so they are never offered as recipients.
  return members.filter(
    (member) => !taken.has(member.id) && (viewer.role === 'admin' || member.id !== viewer.id),
  ) satisfies Array<PublishGrantCandidate>;
});

import type { PackageRole } from '@tarlane/db';
import type { DatabaseClient } from '@tarlane/db/d1';
import type { Fragment, QueryError } from '@tarlane/db/sql';

import { organizations, publishGrants, users } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Context, Effect, Layer, Schema } from 'effect';

import type {
  GrantAuditRow,
  NpmGrantTarget,
  PackageAccessRole,
  PublishTarget,
  RoleSubject,
} from './publish-grants.helpers.ts';

import {
  packageRoleRequiredMessage,
  publishAccessRequired,
  PublishGrantError,
  scopeOfPackageName,
  strongestRole,
} from './publish-grants.helpers.ts';

export {
  buildGrantAuditRow,
  grantAuditStatement,
  grantAuditTarget,
  packageRoleRequiredMessage,
  PUBLISH_ACCESS_REQUIRED_MESSAGE,
  PUBLISH_GRANT_ARCHIVED_MESSAGE,
  PUBLISH_GRANT_SELF_GRANT_MESSAGE,
  publishGrantConflictMessage,
  PublishGrantError,
  publishGrantPermissionMessage,
  scopeOfPackageName,
} from './publish-grants.helpers.ts';
export type {
  GrantAuditRow,
  NpmGrantTarget,
  PackageAccessRole,
  PublishTarget,
  RoleSubject,
} from './publish-grants.helpers.ts';

/**
 * Query runner that converts database errors into defects.
 */
type PublishGrantQuery = <A>(
  operation: string,
  run: (client: DatabaseClient) => Effect.Effect<A, QueryError>,
) => Effect.Effect<A>;

/**
 * Builds the core publish-grant read operations bound to a database query runner.
 */
function makePublishGrantLookups(query: PublishGrantQuery) {
  const userHasOrganizationGrant = Effect.fn('PublishGrants.userHasOrganizationGrant')(function* (
    userId: string,
    scope: string,
  ) {
    const row = yield* query('publishGrants.findOrganizationGrant', (client) =>
      Sql.first(
        { id: publishGrants.fields.id },
        client`SELECT "npm_publish_grants"."id"
FROM "npm_publish_grants"
INNER JOIN "npm_organizations" ON "npm_organizations"."id" = "npm_publish_grants"."organization_id"
WHERE (("npm_publish_grants"."user_id" = ${userId}) AND ("npm_organizations"."scope" = ${scope.toLowerCase()}) AND ("npm_organizations"."status" = ${'active'})) LIMIT ${1}`,
      ),
    );
    return row !== undefined;
  });

  const userHasPackageGrant = Effect.fn('PublishGrants.userHasPackageGrant')(function* (
    userId: string,
    packageName: string,
  ) {
    const direct = yield* query('publishGrants.findPackageGrant', (client) =>
      Sql.first(
        { id: publishGrants.fields.id },
        client`SELECT "npm_publish_grants"."id"
FROM "npm_publish_grants"
WHERE (("npm_publish_grants"."user_id" = ${userId}) AND ("npm_publish_grants"."package_name" = ${packageName})) LIMIT ${1}`,
      ),
    );
    if (direct !== undefined) {
      return true;
    }

    const scope = scopeOfPackageName(packageName);
    return scope === null ? false : yield* userHasOrganizationGrant(userId, scope);
  });

  const getPackageGrantRole = Effect.fn('PublishGrants.getPackageGrantRole')(function* (
    userId: string,
    packageName: string,
  ) {
    const scope = scopeOfPackageName(packageName);
    const rows = yield* query('publishGrants.listPackageRoles', (client) =>
      Sql.rows(
        { role: publishGrants.fields.role },
        client`SELECT "npm_publish_grants"."role"
FROM "npm_publish_grants"
LEFT JOIN "npm_organizations" ON "npm_organizations"."id" = "npm_publish_grants"."organization_id"
WHERE ${Sql.and(
          sql`"npm_publish_grants"."user_id" = ${userId}`,
          scope === null
            ? sql`"npm_publish_grants"."package_name" = ${packageName}`
            : Sql.or(
                sql`"npm_publish_grants"."package_name" = ${packageName}`,
                Sql.and(
                  sql`"npm_organizations"."scope" = ${scope}`,
                  sql`"npm_organizations"."status" = ${'active'}`,
                ),
              ),
        )}`,
      ),
    );
    return strongestRole(rows.map((row) => row.role));
  });

  const getOrganizationGrantRole = Effect.fn('PublishGrants.getOrganizationGrantRole')(function* (
    userId: string,
    scope: string,
  ) {
    const rows = yield* query('publishGrants.listOrganizationRoles', (client) =>
      Sql.rows(
        { role: publishGrants.fields.role },
        client`SELECT "npm_publish_grants"."role"
FROM "npm_publish_grants"
INNER JOIN "npm_organizations" ON "npm_organizations"."id" = "npm_publish_grants"."organization_id"
WHERE (("npm_publish_grants"."user_id" = ${userId}) AND ("npm_organizations"."scope" = ${scope.toLowerCase()}) AND ("npm_organizations"."status" = ${'active'}))`,
      ),
    );
    return strongestRole(rows.map((row) => row.role));
  });

  const resolvePackageRole = Effect.fn('PublishGrants.resolvePackageRole')(function* (
    user: RoleSubject,
    packageName: string,
  ): Effect.fn.Return<PackageAccessRole> {
    return user.role === 'admin' ? 'admin' : yield* getPackageGrantRole(user.id, packageName);
  });

  return {
    userHasOrganizationGrant,
    userHasPackageGrant,
    getPackageGrantRole,
    getOrganizationGrantRole,
    resolvePackageRole,
  };
}

/**
 * Publish grant lookups and permission checks over the dashboard database. A failed query is a
 * defect.
 */
export class PublishGrants extends Context.Service<
  PublishGrants,
  {
    /**
     * Whether the user holds a grant covering a package, directly or through its organization
     * scope.
     */
    readonly userHasPackageGrant: (userId: string, packageName: string) => Effect.Effect<boolean>;

    /**
     * Whether the user holds an organization grant for an npm scope.
     */
    readonly userHasOrganizationGrant: (userId: string, scope: string) => Effect.Effect<boolean>;

    /**
     * Fails unless a member's grants allow a publish token for the target.
     *
     * Callers handle administrators before this check; `all` targets never pass.
     */
    readonly assertMemberCanPublishTo: (
      userId: string,
      target: PublishTarget,
    ) => Effect.Effect<void, PublishGrantError>;

    /**
     * The role a user holds through grants on a package, directly or through its organization
     * scope.
     */
    readonly getPackageGrantRole: (
      userId: string,
      packageName: string,
    ) => Effect.Effect<PackageRole | null>;

    /**
     * The role a user holds through an organization grant for an npm scope.
     */
    readonly getOrganizationGrantRole: (
      userId: string,
      scope: string,
    ) => Effect.Effect<PackageRole | null>;

    /**
     * The effective role of a user on a package; administrators always count as `admin`.
     */
    readonly resolvePackageRole: (
      user: RoleSubject,
      packageName: string,
    ) => Effect.Effect<PackageAccessRole>;

    /**
     * Fails unless the user is an administrator or holds at least the required role on the package.
     *
     * Maintainer roles satisfy `maintainer`; only owners satisfy `owner`.
     */
    readonly assertPackageRole: (
      user: RoleSubject,
      packageName: string,
      required: PackageRole,
    ) => Effect.Effect<void, PublishGrantError>;

    /**
     * Whether the actor may add, change, or remove access grants (members or workloads) on a
     * package or organization.
     *
     * Administrators manage everything. Package owners (direct or through the organization) manage
     * direct grants on the package; organization owners manage organization grants and the direct
     * grants on its packages.
     */
    readonly canManageNpmTarget: (
      actor: RoleSubject,
      target: NpmGrantTarget,
    ) => Effect.Effect<boolean>;

    /**
     * Loads the grants matching a condition, with the details their audit events name.
     */
    readonly loadGrantsForAudit: (condition: Fragment) => Effect.Effect<Array<GrantAuditRow>>;
  }
>()('@tarlane/web/PublishGrants') {
  /**
   * Publish grants over the dashboard database.
   */
  static readonly layer: Layer.Layer<PublishGrants, never, Database> = Layer.effect(
    PublishGrants,
    Effect.gen(function* () {
      const database = yield* Database;
      /**
       * Runs one query; a failure is a defect.
       */
      const query: PublishGrantQuery = (operation, run) =>
        database.query(operation, run).pipe(Effect.orDie);
      const lookups = makePublishGrantLookups(query);
      return PublishGrants.of({
        ...lookups,
        assertMemberCanPublishTo: Effect.fn('PublishGrants.assertMemberCanPublishTo')(
          function* (userId, target) {
            const value = target.scopeTarget;
            if (target.scopeType === 'all' || value === null) {
              return yield* publishAccessRequired();
            }

            const allowed =
              target.scopeType === 'organization'
                ? yield* lookups.userHasOrganizationGrant(userId, value)
                : yield* lookups.userHasPackageGrant(userId, value);
            if (!allowed) {
              return yield* publishAccessRequired();
            }

            return undefined;
          },
        ),
        assertPackageRole: Effect.fn('PublishGrants.assertPackageRole')(
          function* (user, packageName, required) {
            const role = yield* lookups.resolvePackageRole(user, packageName);
            const meetsRequirement =
              role === 'admin' ||
              role === 'owner' ||
              (role === 'maintainer' && required === 'maintainer');
            if (meetsRequirement) {
              return undefined;
            }

            return yield* new PublishGrantError({
              reason: 'package_role_required',
              message: packageRoleRequiredMessage(required),
            });
          },
        ),
        canManageNpmTarget: Effect.fn('PublishGrants.canManageNpmTarget')(
          function* (actor, target) {
            if (actor.role === 'admin') {
              return true;
            }

            if (target.packageName !== null) {
              return (yield* lookups.getPackageGrantRole(actor.id, target.packageName)) === 'owner';
            }

            return (
              target.organizationScope !== null &&
              (yield* lookups.getOrganizationGrantRole(actor.id, target.organizationScope)) ===
                'owner'
            );
          },
        ),
        loadGrantsForAudit: Effect.fn('PublishGrants.loadGrantsForAudit')(function* (condition) {
          return yield* query('publishGrants.listForAudit', (client) =>
            Sql.rows(
              {
                id: publishGrants.fields.id,
                userId: publishGrants.fields.userId,
                userEmail: users.fields.email,
                packageName: publishGrants.fields.packageName,
                organizationId: publishGrants.fields.organizationId,
                organizationScope: Schema.NullOr(organizations.fields.scope),
                role: publishGrants.fields.role,
              },
              client`SELECT "npm_publish_grants"."id",
  "npm_publish_grants"."user_id" AS "userId",
  "users"."email" AS "userEmail",
  "npm_publish_grants"."package_name" AS "packageName",
  "npm_publish_grants"."organization_id" AS "organizationId",
  "npm_organizations"."scope" AS "organizationScope",
  "npm_publish_grants"."role"
FROM "npm_publish_grants"
INNER JOIN "users" ON "users"."id" = "npm_publish_grants"."user_id"
LEFT JOIN "npm_organizations" ON "npm_organizations"."id" = "npm_publish_grants"."organization_id"
WHERE ${condition}`,
            ),
          );
        }),
      });
    }),
  );
}

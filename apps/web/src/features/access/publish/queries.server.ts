import type { RoleSubject } from '@/server/services/publish-grants.service.ts';
import type { DatabaseClient } from '@tarlane/db/d1';

import { db } from '@/server/runtime/db.server.ts';
import { ResponseHeaders } from '@/server/runtime/request.server.ts';
import {
  PublishGrantError,
  PublishGrants,
  publishGrantPermissionMessage,
  scopeOfPackageName,
} from '@/server/services/publish-grants.service.ts';
import { organizations, publishGrants, users } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Schema } from 'effect';

/**
 * Sets the cache header for per-user grant data.
 */
export const setPrivateNoStore = ResponseHeaders.use((headers) =>
  headers.set('cache-control', 'private, no-store'),
);

/**
 * Selects grant rows joined with member and organization details.
 */
export function selectGrants(client: DatabaseClient, suffix: Sql.Fragment = sql``) {
  return Sql.rows(
    {
      id: publishGrants.fields.id,
      userId: publishGrants.fields.userId,
      userEmail: users.fields.email,
      userDisplayName: users.fields.displayName,
      userRole: users.fields.role,
      packageName: publishGrants.fields.packageName,
      organizationId: publishGrants.fields.organizationId,
      organizationScope: Schema.NullOr(organizations.fields.scope),
      organizationName: Schema.NullOr(organizations.fields.displayName),
      organizationStatus: Schema.NullOr(organizations.fields.status),
      role: publishGrants.fields.role,
      createdAt: publishGrants.fields.createdAt,
    },
    client`SELECT "npm_publish_grants"."id",
  "npm_publish_grants"."user_id" AS "userId",
  "users"."email" AS "userEmail",
  "users"."display_name" AS "userDisplayName",
  "users"."role" AS "userRole",
  "npm_publish_grants"."package_name" AS "packageName",
  "npm_publish_grants"."organization_id" AS "organizationId",
  "npm_organizations"."scope" AS "organizationScope",
  "npm_organizations"."display_name" AS "organizationName",
  "npm_organizations"."status" AS "organizationStatus",
  "npm_publish_grants"."role",
  "npm_publish_grants"."created_at" AS "createdAt"
FROM "npm_publish_grants"
INNER JOIN "users" ON "users"."id" = "npm_publish_grants"."user_id"
LEFT JOIN "npm_organizations" ON "npm_organizations"."id" = "npm_publish_grants"."organization_id" ${suffix}`,
  );
}

/**
 * Target of a grant: one package or one organization.
 */
export type GrantTarget = {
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
   * Whether the covered organization is archived; false for package grants or unknown
   * organizations.
   */
  organizationArchived?: boolean | undefined;
};

/**
 * Looks up the npm scope and archive state of an organization, or null when it does not exist.
 */
const findOrganization = Effect.fnUntraced(function* (organizationId: string) {
  const row = yield* db('organizations.findById', (client) =>
    Sql.first(
      { scope: organizations.fields.scope, status: organizations.fields.status },
      client`SELECT "npm_organizations"."scope", "npm_organizations"."status"
FROM "npm_organizations"
WHERE "npm_organizations"."id" = ${organizationId}`,
    ),
  );
  return row === undefined ? null : { scope: row.scope, archived: row.status === 'archived' };
});

/**
 * Fails unless the actor may manage grants on the target.
 */
export const assertCanManageGrants = Effect.fnUntraced(function* (
  actor: RoleSubject,
  target: GrantTarget,
) {
  const grants = yield* PublishGrants;
  if (!(yield* grants.canManageNpmTarget(actor, target))) {
    return yield* new PublishGrantError({
      reason: 'permission',
      message: publishGrantPermissionMessage(
        target.packageName === null ? 'organization' : 'package',
      ),
    });
  }

  return undefined;
});

/**
 * Looks up whether the organization owning a scoped package is archived.
 */
const isScopedPackageOrganizationArchived = Effect.fnUntraced(function* (packageName: string) {
  const scope = scopeOfPackageName(packageName);
  if (scope === null) {
    return false;
  }

  const row = yield* db('organizations.findStatusByScope', (client) =>
    Sql.first(
      { status: organizations.fields.status },
      client`SELECT "npm_organizations"."status"
FROM "npm_organizations"
WHERE "npm_organizations"."scope" = ${scope}`,
    ),
  );
  return row?.status === 'archived';
});

/**
 * Resolves a validated target input, adding the organization scope and archive status when it
 * exists (including for direct package targets under an archived organization scope).
 */
export const resolveTarget = Effect.fnUntraced(function* (input: {
  readonly packageName?: string | null | undefined;
  readonly organizationId?: string | null | undefined;
}) {
  const packageName = input.packageName ?? null;
  const organizationId = input.organizationId ?? null;
  const organization = organizationId === null ? null : yield* findOrganization(organizationId);
  const organizationArchived =
    organization !== null
      ? organization.archived
      : packageName !== null && (yield* isScopedPackageOrganizationArchived(packageName));
  return {
    packageName,
    organizationId,
    organizationScope: organization?.scope ?? null,
    organizationArchived,
  } satisfies GrantTarget;
});

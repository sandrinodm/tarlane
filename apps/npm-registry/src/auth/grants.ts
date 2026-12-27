import type { PackageRole } from '@tarlane/db';

import { organizations, publishGrants } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { Effect, Option, Schema } from 'effect';

import type { AuthToken, OwnerGrants } from './token-types.ts';

import { RequestAuth, tokenRequiresPublishGrant } from './token-types.ts';

/**
 * Picks the stronger of two package roles, where `owner` beats `maintainer`.
 */
function strongestRole(current: PackageRole | undefined, next: PackageRole): PackageRole {
  return current === 'owner' || next === 'owner' ? 'owner' : 'maintainer';
}

/**
 * Loads the token owner's package and organization grants in one query.
 */
export const queryOwnerGrants = Effect.fnUntraced(function* (token: AuthToken) {
  const packageNames = new Map<string, PackageRole>();
  const scopes = new Map<string, PackageRole>();
  const ownerUserId = token.ownerUserId;
  if (ownerUserId !== null) {
    const database = yield* Database;
    const rows = yield* database.query('publishGrants.forOwner', (db) =>
      Sql.rows(
        {
          packageName: publishGrants.fields.packageName,
          organizationScope: Schema.NullOr(organizations.fields.scope),
          role: publishGrants.fields.role,
        },
        db`SELECT "npm_publish_grants"."package_name" AS "packageName", "npm_organizations"."scope" AS "organizationScope", "npm_publish_grants"."role"
FROM "npm_publish_grants"
LEFT JOIN "npm_organizations" ON "npm_organizations"."id" = "npm_publish_grants"."organization_id" AND "npm_organizations"."status" = ${'active'}
WHERE "npm_publish_grants"."user_id" = ${ownerUserId}`,
      ),
    );
    for (const row of rows) {
      if (row.packageName !== null) {
        packageNames.set(
          row.packageName,
          strongestRole(packageNames.get(row.packageName), row.role),
        );
      }

      if (row.organizationScope !== null) {
        scopes.set(
          row.organizationScope,
          strongestRole(scopes.get(row.organizationScope), row.role),
        );
      }
    }
  }

  return { packageNames, scopes } satisfies OwnerGrants;
});

/**
 * Loads the owner grants of a token, once per request when the request's {@link RequestAuth} is
 * available, so revoking a grant applies from the next request. Code that runs outside a request
 * (scripts, specs) has no `RequestAuth` and queries every time.
 */
const loadOwnerGrants = Effect.fnUntraced(function* (token: AuthToken) {
  const auth = yield* Effect.serviceOption(RequestAuth);
  return Option.isSome(auth)
    ? yield* auth.value.ownerGrants(token)
    : yield* queryOwnerGrants(token);
});

/**
 * Checks the owner publish grant for a package. Tokens that do not need grants always pass; others
 * need a package grant for the exact name or an organization grant for the package scope (also for
 * packages that do not exist yet).
 */
export const ownerGrantAllows = Effect.fn('ownerGrantAllows')(function* (
  token: AuthToken,
  packageName: string,
  scope: string | null,
) {
  if (!tokenRequiresPublishGrant(token)) {
    return true;
  }

  const grants = yield* loadOwnerGrants(token);
  return grants.packageNames.has(packageName) || (scope !== null && grants.scopes.has(scope));
});

/**
 * Resolves the strongest grant role the token owner holds for a package, across its package grant
 * and its organization grant. Returns null without any covering grant.
 */
export const ownerGrantRole = Effect.fn('ownerGrantRole')(function* (
  token: AuthToken,
  packageName: string,
  scope: string | null,
) {
  const grants = yield* loadOwnerGrants(token);
  const byPackage = grants.packageNames.get(packageName);
  const byScope = scope === null ? undefined : grants.scopes.get(scope);
  if (byPackage === undefined && byScope === undefined) {
    return null;
  }

  return byPackage === 'owner' || byScope === 'owner'
    ? ('owner' as const)
    : ('maintainer' as const);
});

import { organizations, packages } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { Effect } from 'effect';

import { RegistryError } from '../runtime/errors.ts';

/**
 * Active organization context attached to scoped npm package publishes.
 */
export type PublishOrganization = {
  /**
   * Internal organization id used for package ownership.
   */
  id: string;

  /**
   * Organization slug without the npm scope prefix.
   */
  slug: string;

  /**
   * Npm scope owned by the organization.
   */
  scope: string;
};

/**
 * Failure for scoped publishes without an active owning organization.
 */
function organizationRequired(): RegistryError {
  return RegistryError.create(
    403,
    'forbidden',
    'an active organization is required to publish scoped packages',
    'E_ORGANIZATION_REQUIRED',
  );
}

/**
 * Failure for publishes into an archived organization scope.
 */
function organizationArchived(): RegistryError {
  return RegistryError.create(
    403,
    'forbidden',
    'archived organizations cannot publish packages',
    'E_ORGANIZATION_ARCHIVED',
  );
}

/**
 * Resolves the owning organization for npm publish activation.
 *
 * Unscoped packages do not require organization ownership. Scoped packages must match an active
 * organization before publish attempts or R2 writes occur.
 */
export const resolvePublishOrganization = Effect.fn('resolvePublishOrganization')(
  function* (input: { packageName: string; scope: string | null }) {
    if (input.scope === null) {
      return null;
    }

    const scope = input.scope;
    const database = yield* Database;
    const organization = yield* database.query('organizations.findByScope', (db) =>
      Sql.first(
        {
          id: organizations.fields.id,
          slug: organizations.fields.slug,
          scope: organizations.fields.scope,
          status: organizations.fields.status,
        },
        db`SELECT "npm_organizations"."id",
  "npm_organizations"."slug",
  "npm_organizations"."scope",
  "npm_organizations"."status"
FROM "npm_organizations"
WHERE "npm_organizations"."scope" = ${scope} LIMIT ${1}`,
      ),
    );
    if (organization === undefined) {
      return yield* organizationRequired();
    }

    if (organization.status === 'archived') {
      return yield* organizationArchived();
    }

    const packageRow = yield* database.query('packages.organization', (db) =>
      Sql.first(
        {
          organizationId: packages.fields.organizationId,
          scope: packages.fields.scope,
        },
        db`SELECT "npm_packages"."organization_id" AS "organizationId", "npm_packages"."scope"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${input.packageName} LIMIT ${1}`,
      ),
    );
    if (
      packageRow !== undefined &&
      (packageRow.scope !== input.scope ||
        (packageRow.organizationId !== null && packageRow.organizationId !== organization.id))
    ) {
      return yield* RegistryError.create(
        409,
        'conflict',
        'stored package organization does not match the publish scope',
        'E_ORGANIZATION_MISMATCH',
      );
    }

    return {
      id: organization.id,
      slug: organization.slug,
      scope: organization.scope,
    } satisfies PublishOrganization;
  },
);

/**
 * Re-checks organization status immediately before publish activation commits.
 */
export const ensurePublishOrganizationStillActive = Effect.fn(
  'ensurePublishOrganizationStillActive',
)(function* (organization: PublishOrganization) {
  const database = yield* Database;
  const current = yield* database.query('organizations.status', (db) =>
    Sql.first(
      { status: organizations.fields.status },
      db`SELECT "npm_organizations"."status"
FROM "npm_organizations"
WHERE "npm_organizations"."id" = ${organization.id} LIMIT ${1}`,
    ),
  );
  if (current === undefined) {
    return yield* organizationRequired();
  }

  if (current.status === 'archived') {
    return yield* organizationArchived();
  }

  return undefined;
});

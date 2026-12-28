import { INPUT_LIMITS } from '@/input-limits.ts';
import { prefixedId } from '@/server/ids.server.ts';
import { decodeInput } from '@/server/runtime/bridge.server.ts';
import { WebConfig } from '@/server/runtime/config.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { WebError } from '@/server/runtime/errors.server.ts';
import { buildAuditStatement } from '@/server/services/audit-logs.service.ts';
import { revokeOrganizationWorkloadSessionsStatement } from '@/server/services/workloads.service.ts';
import { nowSeconds } from '@/server/utils.server.ts';
import { maxLengthCheck } from '@/shared/form-schemas.ts';
import { organizations, packages } from '@tarlane/db';
import { Database, isUniqueConstraintViolation } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Schema, SchemaTransformation } from 'effect';

import type {
  OrganizationDetailSnapshot,
  OrganizationManagementSnapshot,
  OrganizationStatus,
} from './model.ts';

import {
  loadOrganizationForAudit,
  loadOrganizationSummaryBySlug,
  npmRegistryPublicUrl,
  numericMetric,
  selectOrganizationSummaries,
  setPrivateNoStore,
  toOrganizationSummary,
} from './queries.server.ts';

/**
 * Message shown when a requested organization does not exist.
 */
const ORGANIZATION_NOT_FOUND_MESSAGE = 'organization was not found';

/**
 * Message shown when an organization slug is already taken.
 */
const ORGANIZATION_SLUG_EXISTS_MESSAGE = 'organization slug already exists';

/**
 * Label of the display name field in validation messages.
 */
const DISPLAY_NAME_LABEL = 'Display name';

/**
 * Most organizations the management overview lists.
 */
const ORGANIZATION_LIST_LIMIT = 100;

/**
 * Most packages the organization detail page lists.
 */
const ORGANIZATION_PACKAGE_LIMIT = 100;

/**
 * Overview queries that may run at the same time.
 */
const OVERVIEW_QUERY_CONCURRENCY = 5;

/**
 * Builds the failure for an organization that does not exist.
 */
const organizationNotFound = () =>
  new WebError({ reason: 'not_found', message: ORGANIZATION_NOT_FOUND_MESSAGE });

/**
 * Builds the failure for an organization slug that is already taken.
 */
const slugExists = () =>
  new WebError({ reason: 'conflict', message: ORGANIZATION_SLUG_EXISTS_MESSAGE });

/**
 * Trimmed non-empty string, as `z.string().trim().min(1)` accepted.
 */
const TrimmedNonEmpty = Schema.Trim.check(Schema.isMinLength(1));

/**
 * Normalizes optional text fields from organization forms: trims, turns blank into null, then caps
 * the length of what is left.
 */
const optionalText = (label: string, limit: number) =>
  Schema.String.pipe(
    Schema.decodeTo(
      Schema.NullOr(Schema.String.check(maxLengthCheck(label, limit))),
      SchemaTransformation.transform({
        decode: (value: string) => {
          const trimmed = value.trim();
          return trimmed.length === 0 ? null : trimmed;
        },
        encode: (value: string | null) => value ?? '',
      }),
    ),
  );

/**
 * Npm scope slug without a leading @.
 */
const OrganizationSlugSchema = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(80),
).pipe(
  Schema.decodeTo(
    Schema.String.check(
      Schema.isPattern(/^[a-z0-9-][a-z0-9._~-]*$/u, {
        message: 'invalid npm organization slug',
      }),
    ),
    SchemaTransformation.transform({
      decode: (value: string) => value.toLowerCase(),
      encode: (value: string) => value,
    }),
  ),
);

/**
 * Request schema for creating an organization scope.
 */
export const CreateOrganizationSchema = Schema.Struct({
  /**
   * Lowercase npm scope slug without the leading `@`.
   */
  slug: OrganizationSlugSchema,

  /**
   * Optional human-readable organization display name.
   */
  displayName: optionalText(DISPLAY_NAME_LABEL, INPUT_LIMITS.displayName),

  /**
   * Optional organization description.
   */
  description: optionalText('Description', INPUT_LIMITS.description),
});

/**
 * Request schema for organization metadata updates.
 */
export const UpdateOrganizationSchema = Schema.Struct({
  /**
   * Internal organization id.
   */
  organizationId: TrimmedNonEmpty,

  /**
   * Updated display name.
   */
  displayName: Schema.Trim.check(
    Schema.isMinLength(1),
    maxLengthCheck(DISPLAY_NAME_LABEL, INPUT_LIMITS.displayName),
  ),

  /**
   * Updated description, or blank to clear.
   */
  description: optionalText('Description', INPUT_LIMITS.description),
});

/**
 * Request schema for organization status mutations.
 */
const OrganizationIdSchema = Schema.Struct({
  /**
   * Internal organization id.
   */
  organizationId: TrimmedNonEmpty,
});

/**
 * Request schema for organization detail lookup.
 */
export const OrganizationDetailSchema = Schema.Struct({
  /**
   * Organization slug without the leading `@`.
   */
  slug: OrganizationSlugSchema,
});

/**
 * Loads organization overview rows and registry-wide organization metrics.
 *
 * Guarded by the signed-in user check, which runs before the response header is set or any query
 * runs.
 */
export const getOrganizationManagementHandler = Effect.fn(
  'npmOrganizations.getOrganizationManagementHandler',
)(function* () {
  yield* (yield* CurrentUser).required;
  yield* setPrivateNoStore;

  const [
    rows,
    organizationCountRow,
    activeCountRow,
    organizationPackageCountRow,
    unownedPackageCountRow,
  ] = yield* loadOverviewRows();
  return {
    metrics: {
      organizationCount: numericMetric(organizationCountRow?.value),
      activeOrganizationCount: numericMetric(activeCountRow?.value),
      organizationPackageCount: numericMetric(organizationPackageCountRow?.value),
      unownedPackageCount: numericMetric(unownedPackageCountRow?.value),
    },
    organizations: rows.map(toOrganizationSummary),
  } satisfies OrganizationManagementSnapshot;
});

/**
 * Loads the organization list and the four registry-wide counts of the management overview.
 */
const loadOverviewRows = Effect.fnUntraced(function* () {
  return yield* Effect.all(
    [
      db('organizations.listWithPackageCounts', (client) =>
        selectOrganizationSummaries(
          client,
          sql`GROUP BY "npm_organizations"."id", "npm_organizations"."slug", "npm_organizations"."scope", "npm_organizations"."display_name", "npm_organizations"."description", "npm_organizations"."status", "npm_organizations"."created_at", "npm_organizations"."updated_at" ORDER BY "npm_organizations"."created_at" DESC, "npm_organizations"."slug" DESC LIMIT ${ORGANIZATION_LIST_LIMIT}`,
        ),
      ),
      db('organizations.count', (client) =>
        Sql.first(
          { value: Schema.Number },
          client`SELECT count(*) AS "value"
FROM "npm_organizations"`,
        ),
      ),
      db('organizations.countActive', (client) =>
        Sql.first(
          { value: Schema.Number },
          client`SELECT count(*) AS "value"
FROM "npm_organizations"
WHERE "npm_organizations"."status" = ${'active'}`,
        ),
      ),
      db('packages.countOwned', (client) =>
        Sql.first(
          { value: Schema.Number },
          client`SELECT count(*) AS "value"
FROM "npm_packages"
WHERE "npm_packages"."organization_id" IS NOT NULL`,
        ),
      ),
      db('packages.countUnowned', (client) =>
        Sql.first(
          { value: Schema.Number },
          client`SELECT count(*) AS "value"
FROM "npm_packages"
WHERE (("npm_packages"."organization_id" IS NULL) AND ("npm_packages"."scope" IS NOT NULL))`,
        ),
      ),
    ],
    { concurrency: OVERVIEW_QUERY_CONCURRENCY },
  );
});

/**
 * Loads a single organization with owned packages and npm command snippets.
 *
 * Guarded by the signed-in user check, which runs after the input is decoded and before the
 * response header is set or any query runs.
 */
export const getOrganizationDetailHandler = Effect.fn(
  'npmOrganizations.getOrganizationDetailHandler',
)(function* (input: unknown) {
  const data = yield* decodeInput(OrganizationDetailSchema)(input);
  yield* (yield* CurrentUser).required;
  yield* setPrivateNoStore;

  const organization = yield* loadOrganizationSummaryBySlug(data.slug);
  if (organization === null) {
    return yield* organizationNotFound();
  }

  const packageRows = yield* db('packages.listForOrganization', (client) =>
    Sql.rows(
      {
        name: packages.fields.name,
        scope: packages.fields.scope,
        visibility: packages.fields.visibility,
        description: packages.fields.description,
        latestVersion: packages.fields.latestVersion,
        updatedAt: packages.fields.updatedAt,
      },
      client`SELECT "npm_packages"."name",
  "npm_packages"."scope",
  "npm_packages"."visibility",
  "npm_packages"."description",
  "npm_packages"."latest_version" AS "latestVersion",
  "npm_packages"."updated_at" AS "updatedAt"
FROM "npm_packages"
WHERE "npm_packages"."organization_id" = ${organization.id}
ORDER BY "npm_packages"."updated_at" DESC, "npm_packages"."name" DESC LIMIT ${ORGANIZATION_PACKAGE_LIMIT}`,
    ),
  );
  const registryUrl = npmRegistryPublicUrl(yield* WebConfig);
  return {
    organization,
    packages: packageRows,
    commands: {
      registryConfig: `npm config set ${organization.scope}:registry ${registryUrl}`,
      init: `npm init --scope=${organization.slug}`,
      publishPublic: 'npm publish --access public',
    },
  } satisfies OrganizationDetailSnapshot;
});

/**
 * Creates a dashboard-managed organization and backfills matching scoped packages.
 *
 * Guarded by the administrator check, which runs after the input is decoded and before any query or
 * write.
 */
export const createOrganizationHandler = Effect.fn('npmOrganizations.createOrganizationHandler')(
  function* (input: unknown) {
    const data = yield* decodeInput(CreateOrganizationSchema)(input);
    const user = yield* (yield* CurrentUser).admin;
    const slug = data.slug;
    const scope = `@${slug}`;
    const existing = yield* db('organizations.findBySlug', (client) =>
      Sql.first(
        { id: organizations.fields.id },
        client`SELECT "npm_organizations"."id"
FROM "npm_organizations"
WHERE "npm_organizations"."slug" = ${slug} LIMIT ${1}`,
      ),
    );
    if (existing !== undefined) {
      return yield* slugExists();
    }

    const id = yield* prefixedId('org');
    const now = yield* nowSeconds;
    const displayName = data.displayName ?? slug;
    const description = data.description;
    const backfillCountRow = yield* db('packages.countBackfill', (client) =>
      Sql.first(
        { value: Schema.Number },
        client`SELECT count(*) AS "value"
FROM "npm_packages"
WHERE (("npm_packages"."scope" = ${scope}) AND ("npm_packages"."organization_id" IS NULL))`,
      ),
    );
    const backfilledPackageCount = numericMetric(backfillCountRow?.value);

    const eventId = yield* prefixedId('evt');
    yield* (yield* Database)
      .query('organizations.createBatch', (client) =>
        Sql.batch(client, [
          client`INSERT INTO "npm_organizations" ${client.insert({
            id,
            slug,
            scope,
            displayName,
            description,
            status: 'active',
            createdAt: now,
            updatedAt: now,
          })}`,
          client`UPDATE "npm_packages" SET "organization_id" = ${id}
WHERE (("npm_packages"."scope" = ${scope}) AND ("npm_packages"."organization_id" IS NULL))`,
          buildAuditStatement(client, {
            id: eventId,
            eventType: 'npm.organization.create',
            actor: { userId: user.id, label: user.email },
            targetType: 'organization',
            targetId: id,
            payload: { slug, scope, displayName, description, backfilledPackageCount },
            now,
          }),
        ]),
      )
      .pipe(
        // Another administrator may have created the organization after the check above.
        Effect.catchTag('DatabaseError', (error) =>
          isUniqueConstraintViolation(error) ? Effect.fail(slugExists()) : Effect.die(error),
        ),
      );

    return { id };
  },
);

/**
 * Updates dashboard-managed organization metadata.
 *
 * Guarded by the administrator check, which runs after the input is decoded and before any query or
 * write.
 */
export const updateOrganizationHandler = Effect.fn('npmOrganizations.updateOrganizationHandler')(
  function* (input: unknown) {
    const data = yield* decodeInput(UpdateOrganizationSchema)(input);
    const user = yield* (yield* CurrentUser).admin;
    const previous = yield* loadOrganizationForAudit(data.organizationId);
    if (previous === null) {
      return yield* organizationNotFound();
    }

    const now = yield* nowSeconds;
    const eventId = yield* prefixedId('evt');
    // Saving the form without a change writes nothing.
    const changes = sql`"npm_organizations"."id" = ${data.organizationId}
  AND ("npm_organizations"."display_name" <> ${data.displayName} OR "npm_organizations"."description" IS NOT ${data.description})`;
    yield* db('organizations.updateBatch', (client) =>
      Sql.batch(client, [
        // Queued before the update, which makes the condition false.
        buildAuditStatement(
          client,
          {
            id: eventId,
            eventType: 'npm.organization.update',
            actor: { userId: user.id, label: user.email },
            targetType: 'organization',
            targetId: data.organizationId,
            payload: {
              previous,
              next: { displayName: data.displayName, description: data.description },
            },
            now,
          },
          sql`EXISTS (SELECT 1 FROM "npm_organizations" WHERE ${changes})`,
        ),
        client`UPDATE "npm_organizations" SET "display_name" = ${data.displayName}, "description" = ${data.description}, "updated_at" = ${now}
WHERE ${changes}`,
      ]),
    );

    return { ok: true };
  },
);

/**
 * Archives an organization, which stops it from owning new publish operations.
 */
export const archiveOrganizationHandler = Effect.fn('npmOrganizations.archiveOrganizationHandler')(
  function* (input: unknown) {
    const data = yield* decodeInput(OrganizationIdSchema)(input);
    return yield* setOrganizationStatus(data.organizationId, 'archived');
  },
);

/**
 * Restores an archived organization.
 */
export const restoreOrganizationHandler = Effect.fn('npmOrganizations.restoreOrganizationHandler')(
  function* (input: unknown) {
    const data = yield* decodeInput(OrganizationIdSchema)(input);
    return yield* setOrganizationStatus(data.organizationId, 'active');
  },
);

/**
 * Applies an organization lifecycle status and writes the canonical audit event.
 *
 * Guarded by the administrator check, which runs before any query or write.
 */
const setOrganizationStatus = Effect.fn('npmOrganizations.setOrganizationStatus')(function* (
  organizationId: string,
  status: OrganizationStatus,
) {
  const user = yield* (yield* CurrentUser).admin;
  const previous = yield* loadOrganizationForAudit(organizationId);
  if (previous === null) {
    return yield* organizationNotFound();
  }

  const eventId = yield* prefixedId('evt');
  const now = yield* nowSeconds;
  // Archiving or restoring twice writes nothing.
  const changes = sql`"npm_organizations"."id" = ${organizationId} AND "npm_organizations"."status" <> ${status}`;
  yield* db('organizations.setStatusBatch', (client) =>
    Sql.batch(client, [
      // Queued before the update, which makes the condition false.
      buildAuditStatement(
        client,
        {
          id: eventId,
          eventType:
            status === 'archived' ? 'npm.organization.archive' : 'npm.organization.restore',
          actor: { userId: user.id, label: user.email },
          targetType: 'organization',
          targetId: organizationId,
          payload: { previous, next: { status } },
          now,
        },
        sql`EXISTS (SELECT 1 FROM "npm_organizations" WHERE ${changes})`,
      ),
      client`UPDATE "npm_organizations" SET "status" = ${status}, "updated_at" = ${now}
WHERE ${changes}`,
      // Archived organization grants authorize nothing, so tokens minted through them must stop
      // working at once.
      ...(status === 'archived'
        ? [revokeOrganizationWorkloadSessionsStatement(client, organizationId, now)]
        : []),
    ]),
  );

  return { ok: true };
});

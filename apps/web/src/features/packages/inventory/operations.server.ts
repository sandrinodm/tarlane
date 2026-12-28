import { decodeInput } from '@/server/runtime/bridge.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { ResponseHeaders } from '@/server/runtime/request.server.ts';
import { organizations, packages } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Schema } from 'effect';

import type { PackageMetricsSummary } from './model.ts';

/**
 * Organization ownership fields displayed with package rows.
 */
type PackageOrganizationSummary = {
  /**
   * Internal organization id.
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

  /**
   * Human-readable organization label.
   */
  displayName: string;

  /**
   * Current lifecycle state for publish permissions.
   */
  status: 'active' | 'archived';
};

/**
 * Package fields displayed by the dashboard package list.
 */
type PackageSummary = {
  /**
   * Exact npm package name.
   */
  name: string;

  /**
   * Optional npm scope.
   */
  scope: string | null;

  /**
   * Package visibility mode.
   */
  visibility: 'public' | 'private';

  /**
   * Optional package description.
   */
  description: string | null;

  /**
   * Version currently assigned to latest.
   */
  latestVersion: string | null;

  /**
   * Owning npm organization for scoped packages, when managed.
   */
  organization: PackageOrganizationSummary | null;

  /**
   * Unix timestamp for the latest package metadata update.
   */
  updatedAt: number;
};

/**
 * Cache header for responses that carry one user's package data.
 */
const PRIVATE_NO_STORE = 'private, no-store';

/**
 * Most packages one list request returns.
 */
const MAX_PACKAGE_LIST_LIMIT = 100;

/**
 * Number of packages returned when the request does not give a limit.
 */
const DEFAULT_PACKAGE_LIST_LIMIT = 50;

/**
 * How many of the list queries run at the same time.
 */
const PACKAGE_LIST_QUERY_CONCURRENCY = 4;

/**
 * Validates package list query input.
 */
const ListPackagesSchema = Schema.Struct({
  /**
   * Case-insensitive literal fragment of the package name.
   */
  search: Schema.optional(Schema.String.check(Schema.isMaxLength(214))),

  /**
   * Name breaking ties in a descending page cursor.
   */
  after: Schema.optional(Schema.String.check(Schema.isMaxLength(214))),

  /**
   * Timestamp of the last row of the previous page.
   */
  updatedAt: Schema.optional(Schema.Number.check(Schema.isInt())),

  /**
   * Maximum number of packages to return.
   */
  limit: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 1, maximum: MAX_PACKAGE_LIST_LIMIT }),
  ).pipe(Schema.withDecodingDefaultType(Effect.succeed(DEFAULT_PACKAGE_LIST_LIMIT))),
});

/**
 * Lists npm packages for the authenticated dashboard.
 *
 * Guarded by the signed-in user check, which runs after the input is decoded and before the
 * response header is set or any query runs.
 */
export const listPackagesHandler = Effect.fn('packages.listPackagesHandler')(function* (
  input: unknown,
) {
  // A missing input means "use the defaults", as the zod object default did.
  const data = yield* decodeInput(ListPackagesSchema)(input === undefined ? {} : input);
  yield* (yield* CurrentUser).required;
  yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE);

  const limit = packageListLimit(data.limit);
  const [rows, packageCountRow, versionCountRow, storageRow] = yield* loadPackageList(limit, data);
  return {
    metrics: {
      packageCount: numericMetric(packageCountRow?.value),
      storageBytes: numericMetric(storageRow?.value),
      versionCount: numericMetric(versionCountRow?.value),
    } satisfies PackageMetricsSummary,
    hasMore: rows.length > limit,
    packages: rows.slice(0, limit).map((row) => ({
      name: row.name,
      scope: row.scope,
      visibility: row.visibility,
      description: row.description,
      latestVersion: row.latestVersion,
      organization:
        row.organizationId === null
          ? null
          : {
              id: row.organizationId,
              slug: row.organizationSlug ?? '',
              scope: row.organizationScope ?? '',
              displayName: row.organizationDisplayName ?? '',
              status: row.organizationStatus ?? 'active',
            },
      updatedAt: row.updatedAt,
    })) satisfies Array<PackageSummary>,
  };
});

/**
 * Clamps the requested limit to a whole number between 1 and the maximum. A non-finite request
 * counts as 1.
 */
function packageListLimit(requested: number): number {
  const requestedLimit = Number.isFinite(requested) ? Math.trunc(requested) : 1;
  return Math.min(MAX_PACKAGE_LIST_LIMIT, Math.max(1, requestedLimit));
}

/**
 * Runs the package page query and the three dashboard counters together.
 */
const loadPackageList = Effect.fnUntraced(function* (
  limit: number,
  filters: typeof ListPackagesSchema.Type,
) {
  const { search, after, updatedAt } = filters;
  return yield* Effect.all(
    [
      db('packages.listWithOrganizations', (client) =>
        Sql.rows(
          {
            name: packages.fields.name,
            scope: packages.fields.scope,
            visibility: packages.fields.visibility,
            description: packages.fields.description,
            latestVersion: packages.fields.latestVersion,
            updatedAt: packages.fields.updatedAt,
            organizationId: Schema.NullOr(organizations.fields.id),
            organizationSlug: Schema.NullOr(organizations.fields.slug),
            organizationScope: Schema.NullOr(organizations.fields.scope),
            organizationDisplayName: Schema.NullOr(organizations.fields.displayName),
            organizationStatus: Schema.NullOr(organizations.fields.status),
          },
          client`SELECT "npm_packages"."name",
  "npm_packages"."scope",
  "npm_packages"."visibility",
  "npm_packages"."description",
  "npm_packages"."latest_version" AS "latestVersion",
  "npm_packages"."updated_at" AS "updatedAt",
  "npm_organizations"."id" AS "organizationId",
  "npm_organizations"."slug" AS "organizationSlug",
  "npm_organizations"."scope" AS "organizationScope",
  "npm_organizations"."display_name" AS "organizationDisplayName",
  "npm_organizations"."status" AS "organizationStatus"
FROM "npm_packages"
LEFT JOIN "npm_organizations" ON "npm_packages"."organization_id" = "npm_organizations"."id"
WHERE ${Sql.and(
            search ? sql`instr(lower("npm_packages"."name"),lower(${search})) > 0` : undefined,
            after && updatedAt !== undefined
              ? Sql.or(
                  sql`"npm_packages"."updated_at" < ${updatedAt}`,
                  Sql.and(
                    sql`"npm_packages"."updated_at" = ${updatedAt}`,
                    sql`"npm_packages"."name" < ${after}`,
                  ),
                )
              : undefined,
          )}
ORDER BY "npm_packages"."updated_at" DESC, "npm_packages"."name" DESC LIMIT ${limit + 1}`,
        ),
      ),
      db('packages.count', (client) =>
        Sql.first(
          { value: Schema.Number },
          client`SELECT count(*) AS "value"
FROM "npm_packages"`,
        ),
      ),
      db('packageVersions.count', (client) =>
        Sql.first(
          { value: Schema.Number },
          client`SELECT count(*) AS "value"
FROM "npm_package_versions"`,
        ),
      ),
      db('attachments.sumLength', (client) =>
        Sql.first(
          { value: Schema.Number },
          client`SELECT coalesce(sum("npm_attachments"."length"), 0) AS "value"
FROM "npm_attachments"`,
        ),
      ),
    ],
    { concurrency: PACKAGE_LIST_QUERY_CONCURRENCY },
  );
});

/**
 * Converts database aggregate output into a finite number for UI metrics.
 */
function numericMetric(value: unknown): number {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number : 0;
}

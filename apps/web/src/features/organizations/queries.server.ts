import type { WebConfig } from '@/server/runtime/config.server.ts';
import type { DatabaseClient } from '@tarlane/db/d1';

import { db } from '@/server/runtime/db.server.ts';
import { ResponseHeaders } from '@/server/runtime/request.server.ts';
import { organizations } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Option, Schema } from 'effect';

import type { OrganizationStatus, OrganizationSummary } from './model.ts';

/**
 * Matches the trailing slashes a registry URL may end with.
 */
const TRAILING_SLASHES_PATTERN = /\/+$/u;

/**
 * Sets the cache header for organization data.
 */
export const setPrivateNoStore = ResponseHeaders.use((headers) =>
  headers.set('cache-control', 'private, no-store'),
);

/**
 * Selects one organization summary per organization, with package aggregates.
 */
export function selectOrganizationSummaries(client: DatabaseClient, suffix: Sql.Fragment = sql``) {
  return Sql.rows(
    {
      id: organizations.fields.id,
      slug: organizations.fields.slug,
      scope: organizations.fields.scope,
      displayName: organizations.fields.displayName,
      description: organizations.fields.description,
      status: organizations.fields.status,
      createdAt: organizations.fields.createdAt,
      updatedAt: organizations.fields.updatedAt,
      packageCount: Schema.Number,
      latestPackageUpdatedAt: Schema.NullOr(Schema.Number),
    },
    client`SELECT "npm_organizations"."id",
  "npm_organizations"."slug",
  "npm_organizations"."scope",
  "npm_organizations"."display_name" AS "displayName",
  "npm_organizations"."description",
  "npm_organizations"."status",
  "npm_organizations"."created_at" AS "createdAt",
  "npm_organizations"."updated_at" AS "updatedAt",
  count("npm_packages"."name") AS "packageCount",
  max("npm_packages"."updated_at") AS "latestPackageUpdatedAt"
FROM "npm_organizations"
LEFT JOIN "npm_packages" ON "npm_packages"."organization_id" = "npm_organizations"."id" ${suffix}`,
  );
}

/**
 * Returns the public npm registry URL used in organization setup commands.
 */
export function npmRegistryPublicUrl(config: WebConfig['Service']): string {
  const configured = Option.getOrElse(
    Option.map(config.npmRegistryPublicUrl, (url) => url.replace(TRAILING_SLASHES_PATTERN, '')),
    () => '',
  );
  return configured || 'http://127.0.0.1:8787';
}

/**
 * Converts an aggregate organization row into the public summary shape.
 */
export function toOrganizationSummary(row: {
  id: string;
  slug: string;
  scope: string;
  displayName: string;
  description: string | null;
  status: OrganizationStatus;
  packageCount: unknown;
  latestPackageUpdatedAt: number | null;
  createdAt: number;
  updatedAt: number;
}): OrganizationSummary {
  return {
    id: row.id,
    slug: row.slug,
    scope: row.scope,
    displayName: row.displayName,
    description: row.description,
    status: row.status,
    packageCount: numericMetric(row.packageCount),
    latestPackageUpdatedAt: row.latestPackageUpdatedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Loads one organization summary by slug, including package aggregates.
 */
export const loadOrganizationSummaryBySlug = Effect.fnUntraced(function* (slug: string) {
  const rows = yield* db('organizations.findSummaryBySlug', (client) =>
    selectOrganizationSummaries(
      client,
      sql`WHERE "npm_organizations"."slug" = ${slug} GROUP BY "npm_organizations"."id", "npm_organizations"."slug", "npm_organizations"."scope", "npm_organizations"."display_name", "npm_organizations"."description", "npm_organizations"."status", "npm_organizations"."created_at", "npm_organizations"."updated_at" LIMIT ${1}`,
    ),
  );
  return rows[0] === undefined ? null : toOrganizationSummary(rows[0]);
});

/**
 * Loads organization fields used in audit payloads.
 */
export const loadOrganizationForAudit = Effect.fnUntraced(function* (organizationId: string) {
  const row = yield* db('organizations.findForAudit', (client) =>
    Sql.first(
      {
        slug: organizations.fields.slug,
        scope: organizations.fields.scope,
        displayName: organizations.fields.displayName,
        description: organizations.fields.description,
        status: organizations.fields.status,
      },
      client`SELECT "npm_organizations"."slug",
  "npm_organizations"."scope",
  "npm_organizations"."display_name" AS "displayName",
  "npm_organizations"."description",
  "npm_organizations"."status"
FROM "npm_organizations"
WHERE "npm_organizations"."id" = ${organizationId} LIMIT ${1}`,
    ),
  );
  return row ?? null;
});

/**
 * Converts database aggregate output into a finite number for UI metrics.
 */
export function numericMetric(value: unknown): number {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number : 0;
}

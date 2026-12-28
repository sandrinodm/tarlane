import type { DatabaseClient } from '@tarlane/db/d1';

import { db } from '@/server/runtime/db.server.ts';
import { attachments, packages, packageVersions } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect } from 'effect';

/**
 * Loads a package row needed for mutating package metadata.
 */
export const loadPackageForMutation = Effect.fnUntraced(function* (packageName: string) {
  return yield* db('packages.findForMutation', (client) =>
    Sql.first(
      {
        name: packages.fields.name,
        latestVersion: packages.fields.latestVersion,
        metadataRev: packages.fields.metadataRev,
      },
      client`SELECT "npm_packages"."name", "npm_packages"."latest_version" AS "latestVersion", "npm_packages"."metadata_rev" AS "metadataRev"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageName} LIMIT ${1}`,
    ),
  );
});

/**
 * Loads package versions targeted by a dashboard mutation.
 */
export const loadTargetVersions = Effect.fnUntraced(function* (
  packageName: string,
  version: string | null,
  status: 'active' | null,
) {
  return yield* db('packageVersions.listTargets', (client) =>
    Sql.rows(
      { version: packageVersions.fields.version },
      client`SELECT "npm_package_versions"."version"
FROM "npm_package_versions"
WHERE ${Sql.and(sql`"npm_package_versions"."package_name" = ${packageName}`, version === null ? undefined : sql`"npm_package_versions"."version" = ${version}`, status === null ? undefined : sql`"npm_package_versions"."status" = ${status}`)}`,
    ),
  );
});

/**
 * Loads attachment object keys for package versions, a slice of versions per statement so the bound
 * parameters stay within D1's limit.
 */
export const loadAttachments = Effect.fnUntraced(function* (
  packageName: string,
  versions: Array<string>,
) {
  const slices = yield* Effect.forEach(
    Sql.chunk(versions, Sql.rowsPerStatement(1, 1)),
    (slice) =>
      db('attachments.listKeys', (client) =>
        Sql.rows(
          { r2Key: attachments.fields.r2Key },
          client`SELECT "npm_attachments"."r2_key" AS "r2Key"
FROM "npm_attachments"
WHERE (("npm_attachments"."package_name" = ${packageName}) AND ("npm_attachments"."version" IN ${Sql.list(slice)}))`,
        ),
      ),
    { concurrency: 1 },
  );
  return slices.flat();
});

/**
 * Loads README object keys for package versions, a slice of versions per statement.
 */
export const loadReadmeKeys = Effect.fnUntraced(function* (
  packageName: string,
  versions: Array<string>,
) {
  const slices = yield* Effect.forEach(
    Sql.chunk(versions, Sql.rowsPerStatement(1, 1)),
    (slice) =>
      db('packageVersions.listReadmeKeys', (client) =>
        Sql.rows(
          { r2Key: packageVersions.fields.readmeR2Key },
          client`SELECT "npm_package_versions"."readme_r2_key" AS "r2Key"
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${packageName}) AND ("npm_package_versions"."version" IN ${Sql.list(slice)}))`,
        ),
      ),
    { concurrency: 1 },
  );
  return slices.flat().flatMap((row) => (row.r2Key === null ? [] : [row.r2Key]));
});

/**
 * Builds the D1 batch statements that revoke live OIDC sessions scoped to a package (whether minted
 * via a direct package grant or an organization grant) and bump `auth_version` on workloads holding
 * direct or organization grants covering the package.
 *
 * When `eventId` is supplied, both statements execute only if that audit row was inserted by the
 * same batch. When `requireNoActiveVersions` is true, both execute only if no active versions of
 * the package remain after earlier statements in the batch.
 */
export function revokePackageOidcSessionsStatements(
  client: DatabaseClient,
  packageName: string,
  options: {
    readonly now: number;
    readonly eventId?: string | undefined;
    readonly requireNoActiveVersions?: boolean | undefined;
  },
) {
  const { now, eventId, requireNoActiveVersions = false } = options;
  const auditGuard =
    eventId === undefined
      ? undefined
      : sql`EXISTS (SELECT 1 FROM "audit_logs" WHERE "audit_logs"."id" = ${eventId})`;
  const noActiveVersionsGuard = requireNoActiveVersions
    ? sql`NOT EXISTS (SELECT 1 FROM "npm_package_versions" WHERE (("npm_package_versions"."package_name" = ${packageName}) AND ("npm_package_versions"."status" = ${'active'})))`
    : undefined;
  const packageScope = packageName.startsWith('@') ? (packageName.split('/')[0] ?? null) : null;
  const orgWorkloadCondition =
    packageScope === null
      ? sql`"npm_workload_grants"."organization_id" IN (SELECT "npm_packages"."organization_id" FROM "npm_packages" WHERE (("npm_packages"."name" = ${packageName}) AND ("npm_packages"."organization_id" IS NOT NULL)))`
      : sql`"npm_workload_grants"."organization_id" IN (
          SELECT "npm_packages"."organization_id" FROM "npm_packages"
          WHERE (("npm_packages"."name" = ${packageName}) AND ("npm_packages"."organization_id" IS NOT NULL))
          UNION
          SELECT "npm_organizations"."id" FROM "npm_organizations"
          WHERE "npm_organizations"."scope" = ${packageScope}
        )`;
  return [
    client`UPDATE "npm_tokens" SET "revoked_at" = ${now}, "updated_at" = ${now}
WHERE ${Sql.and(
      sql`"npm_tokens"."kind" = ${'oidc_session'}`,
      sql`"npm_tokens"."revoked_at" IS NULL`,
      sql`"npm_tokens"."expires_at" > ${now}`,
      auditGuard,
      noActiveVersionsGuard,
      Sql.or(
        sql`"npm_tokens"."id" IN (SELECT "npm_token_scopes"."token_id" FROM "npm_token_scopes" WHERE (("npm_token_scopes"."entity" = ${'package'}) AND ("npm_token_scopes"."target" = ${packageName})))`,
        sql`"npm_tokens"."id" IN (SELECT "npm_oidc_session_workloads"."token_id" FROM "npm_oidc_session_workloads" INNER JOIN "npm_workload_grants" ON "npm_workload_grants"."workload_id" = "npm_oidc_session_workloads"."workload_id" WHERE "npm_workload_grants"."package_name" = ${packageName})`,
      ),
    )}`,
    client`UPDATE "workloads" SET "auth_version" = "workloads"."auth_version" + 1
WHERE ${Sql.and(
      auditGuard,
      noActiveVersionsGuard,
      Sql.or(
        sql`"workloads"."id" IN (SELECT "npm_workload_grants"."workload_id" FROM "npm_workload_grants" WHERE (("npm_workload_grants"."package_name" = ${packageName}) OR (${orgWorkloadCondition})))`,
        sql`"workloads"."id" IN (SELECT "npm_oidc_session_workloads"."workload_id" FROM "npm_oidc_session_workloads" INNER JOIN "npm_token_scopes" ON "npm_token_scopes"."token_id" = "npm_oidc_session_workloads"."token_id" WHERE (("npm_token_scopes"."entity" = ${'package'}) AND ("npm_token_scopes"."target" = ${packageName})))`,
      ),
    )}`,
  ] as const;
}

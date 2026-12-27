import type { DatabaseClient } from '@tarlane/db/d1';
import type { Fragment } from '@tarlane/db/sql';

import { attachments, distTags, packages, packageVersions } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { maxSatisfyingVersion } from '@tarlane/npm';
import { Effect } from 'effect';

import type { PackumentMode } from './compose.ts';

/**
 * Looks up the stored name of a package, which its versions, tags and attachments refer to.
 */
export const getStoredPackageName = Effect.fnUntraced(function* (normalizedName: string) {
  const database = yield* Database;
  const row = yield* database.query('packages.findByNormalizedName', (db) =>
    Sql.first(
      { name: packages.fields.name },
      db`SELECT "npm_packages"."name"
FROM "npm_packages"
WHERE "npm_packages"."normalized_name" = ${normalizedName} LIMIT ${1}`,
    ),
  );
  return row?.name ?? null;
});

/**
 * Uses the normalized name index while preserving canonical names in foreign keys.
 */
export function packageNameQuery(db: DatabaseClient, normalizedName: string) {
  return db`(SELECT name FROM npm_packages WHERE normalized_name = ${normalizedName})`;
}

/**
 * Selects one package and its visibility by normalized name. Only a full packument shows the
 * README, which can be large.
 */
export function packageRowQuery(db: DatabaseClient, normalizedName: string, mode: PackumentMode) {
  return Sql.rows(
    {
      name: packages.fields.name,
      normalized_name: packages.fields.normalizedName,
      visibility: packages.fields.visibility,
      scope: packages.fields.scope,
      description: packages.fields.description,
      readme: packages.fields.readme,
      readme_filename: packages.fields.readmeFilename,
      latest_version: packages.fields.latestVersion,
      homepage: packages.fields.homepage,
      repository_json: packages.fields.repositoryJson,
      keywords_json: packages.fields.keywordsJson,
      license: packages.fields.license,
      author_json: packages.fields.authorJson,
      maintainers_json: packages.fields.maintainersJson,
      metadata_rev: packages.fields.metadataRev,
      created_at: packages.fields.createdAt,
      updated_at: packages.fields.updatedAt,
    },
    db`SELECT "npm_packages"."name",
  "npm_packages"."normalized_name",
  "npm_packages"."visibility",
  "npm_packages"."scope",
  "npm_packages"."description",
  ${mode === 'full' ? sql`"npm_packages"."readme"` : sql`NULL AS "readme"`},
  "npm_packages"."readme_filename",
  "npm_packages"."latest_version",
  "npm_packages"."homepage",
  "npm_packages"."repository_json",
  "npm_packages"."keywords_json",
  "npm_packages"."license",
  "npm_packages"."author_json",
  "npm_packages"."maintainers_json",
  "npm_packages"."metadata_rev",
  "npm_packages"."created_at",
  "npm_packages"."updated_at"
FROM "npm_packages"
WHERE "npm_packages"."normalized_name" = ${normalizedName} LIMIT ${1}`,
  );
}

/**
 * Selects the versions that can appear in the current packument, with the manifest its mode shows.
 */
export function activeVersionsQuery(
  db: DatabaseClient,
  packageFilter: Fragment,
  mode: PackumentMode,
) {
  const manifest =
    mode === 'full'
      ? sql`"npm_package_versions"."manifest_json"`
      : sql`"npm_package_versions"."abbreviated_manifest_json"`;
  return Sql.rows(
    {
      version: packageVersions.fields.version,
      manifest_json: packageVersions.fields.manifestJson,
      created_at: packageVersions.fields.createdAt,
      activated_at: packageVersions.fields.activatedAt,
      readme_r2_key: packageVersions.fields.readmeR2Key,
      readme_filename: packageVersions.fields.readmeFilename,
      readme_content_type: packageVersions.fields.readmeContentType,
      registry_signature: packageVersions.fields.registrySignature,
      registry_signature_key_id: packageVersions.fields.registrySignatureKeyId,
    },
    db`SELECT "npm_package_versions"."version",
  ${manifest} AS "manifest_json",
  "npm_package_versions"."created_at",
  "npm_package_versions"."activated_at",
  "npm_package_versions"."readme_r2_key",
  "npm_package_versions"."readme_filename",
  "npm_package_versions"."readme_content_type",
  "npm_package_versions"."registry_signature",
  "npm_package_versions"."registry_signature_key_id"
FROM "npm_package_versions"
WHERE ${Sql.and(packageFilter, sql`"npm_package_versions"."status" = ${'active'}`)}
ORDER BY "npm_package_versions"."created_at"`,
  );
}

/**
 * Selects tags that point to installable versions.
 */
export function activeDistTagsQuery(db: DatabaseClient, packageFilter: Fragment) {
  return Sql.rows(
    { tag: distTags.fields.tag, version: distTags.fields.version },
    db`SELECT "npm_dist_tags"."tag", "npm_dist_tags"."version"
FROM "npm_dist_tags"
INNER JOIN "npm_package_versions" ON (("npm_package_versions"."package_name" = "npm_dist_tags"."package_name") AND ("npm_package_versions"."version" = "npm_dist_tags"."version") AND ("npm_package_versions"."status" = ${'active'}))
WHERE ${packageFilter}
ORDER BY "npm_dist_tags"."tag"`,
  );
}

/**
 * Selects tarball metadata for active versions.
 */
export function tarballAttachmentsQuery(db: DatabaseClient, packageFilter: Fragment) {
  return Sql.rows(
    {
      version: attachments.fields.version,
      attachment_name: attachments.fields.attachmentName,
      content_type: attachments.fields.contentType,
      r2_key: attachments.fields.r2Key,
      length: attachments.fields.length,
      sha1: attachments.fields.sha1,
      sha512_integrity: attachments.fields.sha512Integrity,
    },
    db`SELECT "npm_attachments"."version",
  "npm_attachments"."attachment_name",
  "npm_attachments"."content_type",
  "npm_attachments"."r2_key",
  "npm_attachments"."length",
  "npm_attachments"."sha1",
  "npm_attachments"."sha512_integrity"
FROM "npm_attachments"
INNER JOIN "npm_package_versions" ON (("npm_package_versions"."package_name" = "npm_attachments"."package_name") AND ("npm_package_versions"."version" = "npm_attachments"."version") AND ("npm_package_versions"."status" = ${'active'}))
WHERE ${Sql.and(packageFilter, sql`"npm_attachments"."kind" = ${'tarball'}`)}`,
  );
}

/**
 * Resolves Version Or Tag for npm package metadata composition. Resolution keeps npm-compatible
 * aliases and internal storage keys aligned.
 */
export const resolveVersionOrTag = Effect.fnUntraced(function* (
  packageName: string,
  versionOrTag: string,
) {
  const database = yield* Database;
  const tags = yield* database.query('distTags.list', (db) =>
    Sql.rows(
      { tag: distTags.fields.tag, version: distTags.fields.version },
      db`SELECT "npm_dist_tags"."tag", "npm_dist_tags"."version"
FROM "npm_dist_tags"
WHERE "npm_dist_tags"."package_name" = ${packageName}`,
    ),
  );
  const tagged = tags.find((row) => row.tag === versionOrTag);
  if (tagged !== undefined) {
    return tagged.version;
  }

  // Exact versions win; anything else is tried as a semver range, as npmjs
  // does for `GET /{package}/{range}`, preferring `latest` when it satisfies.
  const active = yield* database.query('versions.listActiveNames', (db) =>
    Sql.rows(
      { version: packageVersions.fields.version },
      db`SELECT "npm_package_versions"."version"
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${packageName}) AND ("npm_package_versions"."status" = ${'active'}))`,
    ),
  );
  const versions = active.map((row) => row.version);
  if (versions.includes(versionOrTag)) {
    return versionOrTag;
  }

  const latest = tags.find((row) => row.tag === 'latest')?.version;
  if (
    latest !== undefined &&
    versions.includes(latest) &&
    maxSatisfyingVersion([latest], versionOrTag) !== null
  ) {
    return latest;
  }

  return maxSatisfyingVersion(versions, versionOrTag) ?? versionOrTag;
});

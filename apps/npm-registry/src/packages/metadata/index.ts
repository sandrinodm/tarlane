import { attachments, packages, packageVersions } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect } from 'effect';

import type { PackageVisibility } from '../visibility.ts';
import type { PackumentMode, VersionManifestBody } from './compose.ts';

import { RegistryConfig } from '../../runtime/config.ts';
import { parseJsonRecord } from '../../runtime/json.ts';
import {
  composeAbbreviatedPackument,
  composeFullPackument,
  distContext,
  withTarballDist,
} from './compose.ts';
import {
  activeDistTagsQuery,
  activeVersionsQuery,
  getStoredPackageName,
  packageNameQuery,
  packageRowQuery,
  resolveVersionOrTag,
  tarballAttachmentsQuery,
} from './queries.ts';

export { resolvePackumentMode, type PackumentMode } from './compose.ts';

/**
 * Data shape used by npm package metadata composition. The type documents the boundary between
 * npm-compatible payloads and internal registry code.
 */
type PackageMetadata = {
  /**
   * Visibility selected together with the content.
   */
  visibility: PackageVisibility;

  /**
   * Response body composed for the npm-compatible endpoint. This field is part of npm package
   * metadata composition.
   */
  body: unknown;

  /**
   * Current metadata revision used for ETag and mutation conflict checks. This field is part of npm
   * package metadata composition.
   */
  metadataRev: string;

  /**
   * HTTP content type used when returning npm metadata or tarballs. This field is part of npm
   * package metadata composition.
   */
  contentType: string;

  /**
   * Whether any version is installable; false after a full unpublish.
   */
  hasActiveVersions: boolean;
};

/**
 * Data shape used by npm package metadata composition. The type documents the boundary between
 * npm-compatible payloads and internal registry code.
 */
type VersionMetadata = {
  /**
   * Visibility selected together with the content.
   */
  visibility: PackageVisibility;

  /**
   * Response body composed for the npm-compatible endpoint. This field is part of npm package
   * metadata composition.
   */
  body: VersionManifestBody;
};

/**
 * Data shape used by npm package metadata composition. The type documents the boundary between
 * npm-compatible payloads and internal registry code.
 */
type TarballMetadata = {
  /**
   * Visibility selected together with the content.
   */
  visibility: PackageVisibility;

  /**
   * Canonical npm package name after route or document normalization. This field is part of npm
   * package metadata composition.
   */
  packageName: string;

  /**
   * Semver package version associated with this registry row. This field is part of npm package
   * metadata composition.
   */
  version: string;

  /**
   * Tarball or provenance attachment filename from the npm document. This field is part of npm
   * package metadata composition.
   */
  attachmentName: string;

  /**
   * HTTP content type used when returning npm metadata or tarballs. This field is part of npm
   * package metadata composition.
   */
  contentType: string;

  /**
   * R2 object key where package content is stored. This field is part of npm package metadata
   * composition.
   */
  r2Key: string;

  /**
   * Byte length of the package attachment. This field is part of npm package metadata composition.
   */
  length: number;

  /**
   * Legacy SHA-1 digest used by npm tarball metadata. This field is part of npm package metadata
   * composition.
   */
  sha1: string | null;

  /**
   * Subresource Integrity value used by modern npm clients. This field is part of npm package
   * metadata composition.
   */
  sha512Integrity: string | null;
};

/**
 * Composes a package packument from D1 rows.
 *
 * The function keeps D1 as the source of truth and rewrites tarball URLs to the current Worker
 * public URL so package metadata remains portable across local, preview, and production
 * deployments.
 */
export const getPackageMetadata = Effect.fn('getPackageMetadata')(function* (
  normalizedName: string,
  mode: PackumentMode,
) {
  const database = yield* Database;
  const [packageRows, versions, tags, tarballs] = yield* database.query(
    'packages.packument',
    (db) => {
      const name = packageNameQuery(db, normalizedName);
      return Sql.batch(db, [
        packageRowQuery(db, normalizedName, mode),
        activeVersionsQuery(db, sql`"npm_package_versions"."package_name" = ${name}`, mode),
        activeDistTagsQuery(db, sql`"npm_dist_tags"."package_name" = ${name}`),
        tarballAttachmentsQuery(db, sql`"npm_attachments"."package_name" = ${name}`),
      ]);
    },
  );
  const packageRow = packageRows[0];
  if (packageRow === undefined) {
    return null;
  }

  const config = yield* RegistryConfig;
  const tagMap = Object.fromEntries(tags.map((row) => [row.tag, row.version]));
  const context = distContext(config.publicUrl, packageRow.name, tarballs);
  const body =
    mode === 'abbreviated'
      ? composeAbbreviatedPackument(context, packageRow, versions, tagMap)
      : yield* composeFullPackument(context, packageRow, versions, tagMap);
  return {
    body,
    visibility: packageRow.visibility,
    metadataRev: packageRow.metadata_rev,
    hasActiveVersions: versions.length > 0,
    contentType:
      mode === 'abbreviated'
        ? 'application/vnd.npm.install-v1+json; charset=utf-8'
        : 'application/json; charset=utf-8',
  } satisfies PackageMetadata;
});

/**
 * Reads a package's metadata revision, which is the packument ETag.
 */
export const getPackageRevision = Effect.fn('getPackageRevision')(function* (
  normalizedName: string,
) {
  const database = yield* Database;
  const row = yield* database.query('packages.revision', (db) =>
    Sql.first(
      {
        metadataRev: packages.fields.metadataRev,
        visibility: packages.fields.visibility,
      },
      db`SELECT "npm_packages"."metadata_rev" AS "metadataRev", "npm_packages"."visibility"
FROM "npm_packages"
WHERE (("npm_packages"."normalized_name" = ${normalizedName}) AND (EXISTS (SELECT 1
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = "npm_packages"."name") AND ("npm_package_versions"."status" = ${'active'}))))) LIMIT ${1}`,
    ),
  );
  return row ?? null;
});

/**
 * Loads a concrete version manifest or resolves a dist-tag first.
 */
export const getVersionMetadata = Effect.fn('getVersionMetadata')(function* (
  normalizedName: string,
  versionOrTag: string,
) {
  const packageName = yield* getStoredPackageName(normalizedName);
  if (packageName === null) {
    return null;
  }

  const resolvedVersion = yield* resolveVersionOrTag(packageName, versionOrTag);
  const database = yield* Database;
  const [versions, tarballs] = yield* database.query('versions.metadata', (db) =>
    Sql.batch(db, [
      Sql.rows(
        {
          version: packageVersions.fields.version,
          manifest_json: packageVersions.fields.manifestJson,
          created_at: packageVersions.fields.createdAt,
          activated_at: packageVersions.fields.activatedAt,
          registry_signature: packageVersions.fields.registrySignature,
          registry_signature_key_id: packageVersions.fields.registrySignatureKeyId,
          visibility: packages.fields.visibility,
        },
        db`SELECT "npm_package_versions"."version",
  "npm_package_versions"."manifest_json",
  "npm_package_versions"."created_at",
  "npm_package_versions"."activated_at",
  "npm_package_versions"."registry_signature",
  "npm_package_versions"."registry_signature_key_id",
  "npm_packages"."visibility"
FROM "npm_package_versions"
INNER JOIN "npm_packages" ON "npm_packages"."name" = "npm_package_versions"."package_name"
WHERE (("npm_packages"."normalized_name" = ${normalizedName}) AND ("npm_package_versions"."package_name" = ${packageName}) AND ("npm_package_versions"."version" = ${resolvedVersion}) AND ("npm_package_versions"."status" = ${'active'})) LIMIT ${1}`,
      ),
      tarballAttachmentsQuery(
        db,
        sql`"npm_attachments"."package_name" = ${packageName} AND "npm_attachments"."version" = ${resolvedVersion}`,
      ),
    ]),
  );
  const version = versions[0];
  if (version === undefined) {
    return null;
  }

  const config = yield* RegistryConfig;
  const context = distContext(config.publicUrl, packageName, tarballs);
  const manifest = parseJsonRecord(version.manifest_json);
  if (manifest === null) {
    return null;
  }

  return {
    body: withTarballDist(context, version.version, manifest, version),
    visibility: version.visibility,
  } satisfies VersionMetadata;
});

/**
 * Resolves a version or dist-tag to its active version and tarball, for routes that read tarball
 * contents such as the file browser.
 */
export const getVersionTarball = Effect.fn('getVersionTarball')(function* (
  normalizedName: string,
  versionOrTag: string,
) {
  const packageName = yield* getStoredPackageName(normalizedName);
  if (packageName === null) {
    return null;
  }

  const version = yield* resolveVersionOrTag(packageName, versionOrTag);
  const database = yield* Database;
  const row = yield* database.query('attachments.versionTarball', (db) =>
    Sql.first(
      {
        r2Key: attachments.fields.r2Key,
        version: attachments.fields.version,
        visibility: packages.fields.visibility,
      },
      db`SELECT "npm_attachments"."r2_key" AS "r2Key", "npm_attachments"."version", "npm_packages"."visibility"
FROM "npm_attachments"
INNER JOIN "npm_packages" ON "npm_packages"."name" = "npm_attachments"."package_name"
INNER JOIN "npm_package_versions" ON (("npm_package_versions"."package_name" = "npm_attachments"."package_name") AND ("npm_package_versions"."version" = "npm_attachments"."version") AND ("npm_package_versions"."status" = ${'active'}))
WHERE (("npm_packages"."normalized_name" = ${normalizedName}) AND ("npm_attachments"."package_name" = ${packageName}) AND ("npm_attachments"."version" = ${version}) AND ("npm_attachments"."kind" = ${'tarball'})) LIMIT ${1}`,
    ),
  );
  return row === undefined ? null : { ...row, exact: version === versionOrTag };
});

/**
 * Extracts the version a `<unscoped-name>-<version>.tgz` filename claims, or null when the filename
 * does not follow that pattern.
 */
function versionFromTarballName(normalizedName: string, tarballName: string): string | null {
  const unscoped = normalizedName.startsWith('@')
    ? normalizedName.slice(normalizedName.indexOf('/') + 1)
    : normalizedName;
  const prefix = `${unscoped}-`;
  if (!tarballName.startsWith(prefix) || !tarballName.endsWith('.tgz')) {
    return null;
  }

  const version = tarballName.slice(prefix.length, -'.tgz'.length);
  return version.length === 0 ? null : version;
}

/**
 * Resolves tarball metadata from D1 before R2 streaming.
 */
export const getTarballMetadata = Effect.fn('getTarballMetadata')(function* (
  normalizedName: string,
  tarballName: string,
) {
  const database = yield* Database;
  const filenameVersion = versionFromTarballName(normalizedName, tarballName);
  const row = yield* database.query('attachments.findTarball', (db) =>
    Sql.first(
      {
        package_name: attachments.fields.packageName,
        visibility: packages.fields.visibility,
        version: attachments.fields.version,
        attachment_name: attachments.fields.attachmentName,
        content_type: attachments.fields.contentType,
        r2_key: attachments.fields.r2Key,
        length: attachments.fields.length,
        sha1: attachments.fields.sha1,
        sha512_integrity: attachments.fields.sha512Integrity,
      },
      db`SELECT "npm_attachments"."package_name",
  "npm_packages"."visibility",
  "npm_attachments"."version",
  "npm_attachments"."attachment_name",
  "npm_attachments"."content_type",
  "npm_attachments"."r2_key",
  "npm_attachments"."length",
  "npm_attachments"."sha1",
  "npm_attachments"."sha512_integrity"
FROM "npm_attachments"
INNER JOIN "npm_packages" ON "npm_packages"."name" = "npm_attachments"."package_name"
INNER JOIN "npm_package_versions" ON (("npm_package_versions"."package_name" = "npm_attachments"."package_name") AND ("npm_package_versions"."version" = "npm_attachments"."version") AND ("npm_package_versions"."status" = ${'active'}))
WHERE ${Sql.and(sql`"npm_packages"."normalized_name" = ${normalizedName}`, sql`"npm_attachments"."kind" = ${'tarball'}`, sql`"npm_attachments"."attachment_name" = ${tarballName}`, filenameVersion === null ? undefined : sql`"npm_attachments"."version" = ${filenameVersion}`)}
ORDER BY "npm_attachments"."version" ASC, "npm_attachments"."package_name" ASC LIMIT ${1}`,
    ),
  );
  return row === undefined
    ? null
    : ({
        packageName: row.package_name,
        visibility: row.visibility,
        version: row.version,
        attachmentName: row.attachment_name,
        contentType: row.content_type,
        r2Key: row.r2_key,
        length: row.length,
        sha1: row.sha1,
        sha512Integrity: row.sha512_integrity,
      } satisfies TarballMetadata);
});

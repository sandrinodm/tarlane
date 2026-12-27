import { packages, packageVersions } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Clock, Effect, Schema } from 'effect';

import { buildWeightedTokens } from '../search/weights.ts';
import { revisionGuard, isRevisionConflict } from './revisions.ts';

/**
 * Bound the retries when a frequently updated package changes during indexing.
 */
const INDEX_RETRIES = 2;

/**
 * Extracts a string description from `manifest_json` in SQLite, ignoring malformed or non-string
 * values.
 */
function manifestDescriptionSql() {
  const manifest = sql`"npm_package_versions"."manifest_json"`;
  return sql`CASE
    WHEN json_valid(${manifest}) AND json_type(${manifest}) = 'object' AND json_type(${manifest}, '$.description') = 'text'
      THEN CAST(json_extract(${manifest}, '$.description') AS TEXT)
    ELSE ''
  END`;
}

/**
 * Joins string entries from `manifest_json`'s `keywords` array in SQLite, ignoring malformed or
 * non-string entries.
 */
function manifestKeywordsSql() {
  const manifest = sql`"npm_package_versions"."manifest_json"`;
  return sql`CASE
    WHEN json_valid(${manifest}) AND json_type(${manifest}) = 'object' AND json_type(${manifest}, '$.keywords') = 'array'
      THEN COALESCE((SELECT group_concat(value, ' ') FROM json_each(${manifest}, '$.keywords') WHERE type = 'text'), '')
    ELSE ''
  END`;
}

/**
 * Extracts optional author or maintainer metadata from `manifest_json` as searchable text in
 * SQLite.
 */
function manifestMetadataSql(path: '$.author' | '$.maintainers') {
  const manifest = sql`"npm_package_versions"."manifest_json"`;
  return sql`CASE
    WHEN NOT (json_valid(${manifest}) AND json_type(${manifest}) = 'object') THEN ''
    WHEN json_type(${manifest}, ${path}) IS NULL THEN ''
    WHEN json_type(${manifest}, ${path}) = 'true' THEN 'true'
    WHEN json_type(${manifest}, ${path}) = 'false' THEN 'false'
    WHEN json_type(${manifest}, ${path}) = 'null' THEN 'null'
    ELSE CAST(json_extract(${manifest}, ${path}) AS TEXT)
  END`;
}

/**
 * Replace a package’s search tokens from a consistent metadata snapshot, retrying revision
 * conflicts.
 */
export const reindexNpmPackage = Effect.fn('reindexNpmPackage')(function* (
  db: Sql.Client,
  packageName: string,
  timestamp?: number,
) {
  const nowSeconds = timestamp ?? Math.floor((yield* Clock.currentTimeMillis) / 1000);
  yield* replaceTokens(db, packageName, nowSeconds).pipe(
    Effect.retry({ times: INDEX_RETRIES, while: isRevisionConflict }),
  );
});

/**
 * Re-read the active manifest on every attempt. A stale revision must abort before deleting tokens.
 */
const replaceTokens = Effect.fnUntraced(function* (
  db: Sql.Client,
  packageName: string,
  nowSeconds: number,
) {
  const row = yield* Sql.first(
    {
      packageName: packages.fields.name,
      revision: packages.fields.metadataRev,
      scope: packages.fields.scope,
      version: Schema.NullOr(packageVersions.fields.version),
      description: Schema.String,
      keywordsText: Schema.String,
      authorText: Schema.String,
      maintainersText: Schema.String,
    },
    db`SELECT "npm_packages"."name" AS "packageName",
  "npm_packages"."metadata_rev" AS "revision",
  "npm_packages"."scope",
  "npm_package_versions"."version",
  ${manifestDescriptionSql()} AS "description",
  ${manifestKeywordsSql()} AS "keywordsText",
  ${manifestMetadataSql('$.author')} AS "authorText",
  ${manifestMetadataSql('$.maintainers')} AS "maintainersText"
FROM "npm_packages"
LEFT JOIN "npm_package_versions" ON "npm_packages"."name" = "npm_package_versions"."package_name"
  AND "npm_package_versions"."status" = 'active'
WHERE "npm_packages"."name" = ${packageName}
ORDER BY "npm_package_versions"."version" = "npm_packages"."latest_version" DESC, "npm_package_versions"."activated_at" DESC, "npm_package_versions"."created_at" DESC LIMIT ${1}`,
  );
  // Deleting a package cascades to its index. A concurrent recreation owns its own tokens.
  if (row === undefined) {
    return;
  }

  const version = row.version;
  const inserts =
    version === null
      ? []
      : buildWeightedTokens(row).map(
          ([token, weight]) =>
            db`INSERT INTO "npm_search_tokens" ${db.insert({ token, packageName, version, weight, createdAt: nowSeconds })}`,
        );
  yield* Sql.batch(db, [
    revisionGuard(db, packageName, row.revision),
    db`DELETE FROM "npm_search_tokens"
WHERE "npm_search_tokens"."package_name" = ${packageName}`,
    ...inserts,
  ]);
});

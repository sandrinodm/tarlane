import type { Schema } from 'effect';

import { distTags, packageChanges, packages } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { DateTime, Effect, Option } from 'effect';

import type { SearchVisibilityFilter } from './search/index.ts';

import { RequestAuth } from '../auth/tokens.ts';
import { readableVisibilityFilter } from '../auth/visibility-filter.ts';
import { parseJsonArray } from '../runtime/json.ts';
import { nowMillis } from '../runtime/time.ts';
import { searchVisibilityCondition } from './search/index.ts';

/**
 * Largest page `/_changes` returns.
 */
export const MAX_CHANGES_LIMIT = 1000;

/**
 * Most packages `/-/all` returns in one response.
 */
const MAX_ALL_PACKAGES = 10_000;

/**
 * Package names per `IN (…)` list when loading dist-tags, leaving room for the statement's other
 * parameters.
 */
const MAX_NAMES_PER_STATEMENT = 90;

/**
 * Milliseconds in one second, for turning a stored Unix timestamp into a `Date`.
 */
const MILLISECONDS_PER_SECOND = 1000;

/**
 * One CouchDB-style change row.
 */
type PackageChange = {
  /**
   * Monotonic sequence number.
   */
  seq: number;

  /**
   * Package name (CouchDB document id).
   */
  id: string;

  /**
   * Revision after the change.
   */
  changes: Array<{ rev: string }>;

  /**
   * Present when the package was purged.
   */
  deleted?: true;
};

/**
 * Lists package changes after a sequence number, filtered to what the caller may read.
 *
 * Purged packages have no row left to check visibility against, so their deletions are only shown
 * to callers that can read every package.
 */
export const listPackageChanges = Effect.fn('listPackageChanges')(function* (
  filter: SearchVisibilityFilter,
  since: number,
  limit: number,
) {
  const database = yield* Database;
  const visibility = searchVisibilityCondition(filter);
  // Read before listing: rows written in between are picked up next time
  // instead of being skipped by a cursor that jumped past them.
  const headSeq = yield* latestChangeSeqFor(filter);
  const rows = yield* database.query('changes.list', (db) =>
    Sql.rows(
      {
        seq: packageChanges.fields.seq,
        packageName: packageChanges.fields.packageName,
        metadataRev: packageChanges.fields.metadataRev,
        deleted: packageChanges.fields.deleted,
      },
      db`SELECT "npm_package_changes"."seq",
  "npm_package_changes"."package_name" AS "packageName",
  "npm_package_changes"."metadata_rev" AS "metadataRev",
  "npm_package_changes"."deleted"
FROM "npm_package_changes"
LEFT JOIN "npm_packages" ON "npm_packages"."name" = "npm_package_changes"."package_name"
WHERE ${Sql.and(sql`"npm_package_changes"."seq" > ${since}`, visibility === undefined ? undefined : Sql.and(sql`"npm_packages"."name" IS NOT NULL`, visibility))}
ORDER BY "npm_package_changes"."seq" ASC LIMIT ${limit}`,
    ),
  );
  // A short page means every visible change up to the head was returned, so
  // the cursor can skip changes to packages the caller cannot see.
  const lastRowSeq = rows.at(-1)?.seq ?? since;
  return {
    results: rows.map(toPackageChange),
    last_seq: rows.length < limit ? Math.max(lastRowSeq, headSeq) : lastRowSeq,
  };
});

/**
 * Formats one database change row into npm's CouchDB-style change entry.
 */
function toPackageChange(row: {
  seq: number;
  packageName: string;
  metadataRev: string;
  deleted: number;
}): PackageChange {
  const entry: PackageChange = {
    seq: row.seq,
    id: row.packageName,
    changes: [{ rev: row.metadataRev }],
  };
  if (row.deleted === 1) {
    entry.deleted = true;
  }

  return entry;
}

/**
 * One package summary entry returned by `/-/all`.
 */
type AllPackagesEntry = {
  /**
   * Package name.
   */
  name: string;

  /**
   * Latest package description, when present.
   */
  description: string | undefined;

  /**
   * Dist-tag mapping for the package.
   */
  'dist-tags': Record<string, string>;

  /**
   * Stored maintainer list parsed from JSON.
   */
  maintainers: Schema.JsonArray;

  /**
   * Stored keywords list parsed from JSON.
   */
  keywords: Schema.JsonArray;

  /**
   * Last-modified timestamp metadata.
   */
  time: { modified: string };

  /**
   * Map pointing the latest version string to `'latest'`.
   */
  versions: Record<string, string>;
};

/**
 * Response body of `/-/all`: `_updated` plus one summary entry per package name.
 */
type AllPackagesDocument = Record<string, number | AllPackagesEntry>;

/**
 * Highest change sequence visible under `filter`, so restricted callers never observe private
 * package mutation counts or timing through `/_changes`.
 */
export const latestChangeSeqFor = Effect.fnUntraced(function* (filter: SearchVisibilityFilter) {
  const database = yield* Database;
  const visibility = searchVisibilityCondition(filter);
  const row = yield* database.query('changes.latest', (db) =>
    Sql.first(
      { seq: packageChanges.fields.seq },
      visibility === undefined
        ? db`SELECT "npm_package_changes"."seq"
FROM "npm_package_changes"
ORDER BY "npm_package_changes"."seq" DESC LIMIT ${1}`
        : db`SELECT "npm_package_changes"."seq"
FROM "npm_package_changes"
INNER JOIN "npm_packages" ON "npm_packages"."name" = "npm_package_changes"."package_name"
WHERE ${visibility}
ORDER BY "npm_package_changes"."seq" DESC LIMIT ${1}`,
    ),
  );
  return row?.seq ?? 0;
});

/**
 * Highest change sequence visible to the current request caller, used for `since=now`.
 */
export const latestChangeSeq = Effect.gen(function* () {
  const auth = yield* Effect.serviceOption(RequestAuth);
  const token = Option.isSome(auth) ? yield* auth.value.token : null;
  const filter = yield* readableVisibilityFilter(token);
  return yield* latestChangeSeqFor(filter);
});

/**
 * Builds npm's legacy `/-/all` document: one summary per readable package with a latest version,
 * optionally including the boundary `sinceSeconds`.
 */
export const listAllPackages = Effect.fn('listAllPackages')(function* (
  filter: SearchVisibilityFilter,
  sinceSeconds: number | null,
) {
  // Capture before any reads. Timestamps have second precision, so the next
  // request must replay this boundary second to include concurrent updates.
  const updated = yield* nowMillis;
  const database = yield* Database;
  const rows = yield* database.query('all.packages', (db) =>
    Sql.rows(
      {
        name: packages.fields.name,
        description: packages.fields.description,
        keywordsJson: packages.fields.keywordsJson,
        maintainersJson: packages.fields.maintainersJson,
        latestVersion: packages.fields.latestVersion,
        updatedAt: packages.fields.updatedAt,
      },
      db`SELECT "npm_packages"."name",
  "npm_packages"."description",
  "npm_packages"."keywords_json" AS "keywordsJson",
  "npm_packages"."maintainers_json" AS "maintainersJson",
  "npm_packages"."latest_version" AS "latestVersion",
  "npm_packages"."updated_at" AS "updatedAt"
FROM "npm_packages"
WHERE ${Sql.and(sql`"npm_packages"."latest_version" IS NOT NULL`, sinceSeconds === null ? undefined : sql`"npm_packages"."updated_at" >= ${sinceSeconds}`, searchVisibilityCondition(filter))}
ORDER BY "npm_packages"."name" ASC LIMIT ${MAX_ALL_PACKAGES}`,
    ),
  );
  const tags = yield* loadDistTagsByPackage(rows.map((row) => row.name));

  const entries: Array<[string, number | AllPackagesEntry]> = [['_updated', updated]];
  for (const row of rows) {
    entries.push([
      row.name,
      {
        name: row.name,
        description: row.description ?? undefined,
        'dist-tags': tags.get(row.name) ?? {},
        maintainers: parseJsonArray(row.maintainersJson),
        keywords: parseJsonArray(row.keywordsJson),
        time: {
          modified: DateTime.formatIso(
            DateTime.makeUnsafe(row.updatedAt * MILLISECONDS_PER_SECOND),
          ),
        },
        versions: row.latestVersion === null ? {} : { [row.latestVersion]: 'latest' },
      },
    ]);
  }

  return Object.fromEntries(entries) satisfies AllPackagesDocument;
});

/**
 * Loads the dist-tags of the given packages, keyed by package name. Names are queried in chunks of
 * at most `MAX_NAMES_PER_STATEMENT`.
 */
const loadDistTagsByPackage = Effect.fnUntraced(function* (packageNames: ReadonlyArray<string>) {
  const database = yield* Database;
  const tags = new Map<string, Record<string, string>>();
  for (let index = 0; index < packageNames.length; index += MAX_NAMES_PER_STATEMENT) {
    const names = packageNames.slice(index, index + MAX_NAMES_PER_STATEMENT);
    const tagRows = yield* database.query('all.distTags', (db) =>
      Sql.rows(
        {
          packageName: distTags.fields.packageName,
          tag: distTags.fields.tag,
          version: distTags.fields.version,
        },
        db`SELECT "npm_dist_tags"."package_name" AS "packageName", "npm_dist_tags"."tag", "npm_dist_tags"."version"
FROM "npm_dist_tags"
WHERE "npm_dist_tags"."package_name" IN ${Sql.list(names)}`,
      ),
    );
    for (const row of tagRows) {
      tags.set(row.packageName, { ...tags.get(row.packageName), [row.tag]: row.version });
    }
  }

  return tags;
});

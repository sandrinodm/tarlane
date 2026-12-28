import { db } from '@/server/runtime/db.server.ts';
import { packageVersions } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect } from 'effect';

/**
 * Versions listed on one page.
 */
const VERSION_PAGE_SIZE = 100;

/**
 * Page of versions to list for a tab.
 */
type VersionPageInput = {
  /**
   * Tab that will be shown; every status is listed without it.
   */
  readonly tab?: 'package' | 'tags' | 'versions' | 'files' | 'access' | undefined;

  /**
   * Last version of the previous page.
   */
  readonly versionsBefore?: { readonly version: string; readonly createdAt: number } | undefined;

  /**
   * Version to include even when it is not on the page.
   */
  readonly includeVersion?: string | undefined;
};

/**
 * Lists one page of versions, newest first, for the tabs that show versions. The tags and files
 * tabs offer active versions only. `includeVersion` is appended when it exists but is not on the
 * page.
 */
export const listOperationVersions = Effect.fnUntraced(function* (
  packageRow: { readonly name: string; readonly latestVersion: string | null },
  input: VersionPageInput,
) {
  const { tab, versionsBefore: before } = input;
  if (tab === 'package' || tab === 'access') {
    return { rows: [], older: null };
  }

  // The files tab opens on the latest version, which can be older than the listed page.
  const includeVersion =
    input.includeVersion ?? (tab === 'files' ? packageRow.latestVersion : null);
  const matching = Sql.and(
    sql`"npm_package_versions"."package_name" = ${packageRow.name}`,
    tab === 'tags' || tab === 'files'
      ? sql`"npm_package_versions"."status" = ${'active'}`
      : undefined,
  );
  const afterCursor =
    before === undefined
      ? undefined
      : sql`("npm_package_versions"."created_at", "npm_package_versions"."version") < (${before.createdAt}, ${before.version})`;
  // One extra row tells whether another page follows.
  const fetched = yield* selectVersions(
    sql`WHERE ${Sql.and(matching, afterCursor)}
ORDER BY "npm_package_versions"."created_at" DESC, "npm_package_versions"."version" DESC LIMIT ${VERSION_PAGE_SIZE + 1}`,
  );
  const rows = fetched.slice(0, VERSION_PAGE_SIZE);
  const last = rows.at(-1);
  const older =
    fetched.length > VERSION_PAGE_SIZE && last !== undefined
      ? { version: last.version, createdAt: last.createdAt }
      : null;
  if (includeVersion === null || rows.some((row) => row.version === includeVersion)) {
    return { rows, older };
  }

  const included = yield* selectVersions(
    sql`WHERE ${Sql.and(matching, sql`"npm_package_versions"."version" = ${includeVersion}`)}`,
  );
  return { rows: [...rows, ...included], older };
});

/**
 * Selects version rows with the status the operations view shows.
 */
const selectVersions = (suffix: Sql.Fragment) =>
  db('packageVersions.listForOperation', (client) =>
    Sql.rows(
      {
        version: packageVersions.fields.version,
        status: packageVersions.fields.status,
        deprecated: packageVersions.fields.deprecated,
        createdAt: packageVersions.fields.createdAt,
      },
      client`SELECT "npm_package_versions"."version", "npm_package_versions"."status", "npm_package_versions"."deprecated", "npm_package_versions"."created_at" AS "createdAt"
FROM "npm_package_versions" ${suffix}`,
    ),
  );

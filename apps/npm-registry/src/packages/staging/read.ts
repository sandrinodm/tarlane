import { packageVersions, stagedVersions } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { ObjectStorage } from '@tarlane/storage';
import { Effect } from 'effect';

import type { AuthToken } from '../../auth/tokens.ts';
import type { ManagementActor } from '../management/index.ts';

import { RegistryError } from '../../runtime/errors.ts';
import { unixSeconds } from '../../runtime/time.ts';
import {
  canReview,
  removeStagedVersion,
  requireHumanReviewer,
  requireStagedVersion,
  STAGED_VERSION_TTL_SECONDS,
  toStagedVersion,
  versionLifecycleStatus,
} from './helpers.ts';

/**
 * Largest page size accepted by `GET /-/stage`.
 */
const MAX_STAGE_PAGE_SIZE = 100;

/**
 * Number of staged rows read from D1 per keyset chunk while listing.
 */
const STAGE_LIST_CHUNK = 100;

/**
 * Most staged rows a single listing scans; bounds D1 reads and authorization work for one request.
 */
const MAX_STAGE_LIST_SCAN = 2000;

/**
 * The not-found reason for a version that is neither published nor staged for the caller.
 */
const VERSION_NOT_FOUND = 'version not found';

/**
 * Lists staged versions the token may review, newest first.
 *
 * Visibility is decided per package with the same check as publishing. Tokens that cannot publish
 * see nothing and cost no scan. Otherwise ids are read from D1 in bounded keyset chunks, each
 * distinct package is authorized once, and only the requested page of full rows is loaded. The scan
 * stops at `MAX_STAGE_LIST_SCAN`, so `total` is exact up to that many staged rows.
 */
export const listStagedVersions = Effect.fn('listStagedVersions')(function* (
  token: AuthToken,
  options: { packageName: string | null; page: number; perPage: number },
) {
  const perPage = Math.min(Math.max(options.perPage, 1), MAX_STAGE_PAGE_SIZE);
  const page = Math.max(options.page, 0);
  if (token.canPublish !== 1) {
    return { items: [], page, perPage, total: 0 };
  }

  const database = yield* Database;
  const cutoff = (yield* unixSeconds) - STAGED_VERSION_TTL_SECONDS;
  const decisions = new Map<string, boolean>();
  const visibleIds: Array<string> = [];
  let cursor: { createdAt: number; id: string } | null = null;
  let scanned = 0;
  while (scanned < MAX_STAGE_LIST_SCAN) {
    const after = cursor;
    const chunk: Array<{ id: string; packageName: string; createdAt: number }> =
      yield* database.query('staging.listIds', (db) =>
        Sql.rows(
          {
            id: stagedVersions.fields.id,
            packageName: stagedVersions.fields.packageName,
            createdAt: stagedVersions.fields.createdAt,
          },
          db`SELECT "npm_staged_versions"."id", "npm_staged_versions"."package_name" AS "packageName", "npm_staged_versions"."created_at" AS "createdAt"
FROM "npm_staged_versions"
WHERE ${Sql.and(
            sql`"npm_staged_versions"."created_at" >= ${cutoff}`,
            options.packageName === null
              ? undefined
              : sql`"npm_staged_versions"."package_name" = ${options.packageName}`,
            after === null
              ? undefined
              : Sql.or(
                  sql`"npm_staged_versions"."created_at" < ${after.createdAt}`,
                  Sql.and(
                    sql`"npm_staged_versions"."created_at" = ${after.createdAt}`,
                    sql`"npm_staged_versions"."id" < ${after.id}`,
                  ),
                ),
          )}
ORDER BY "npm_staged_versions"."created_at" DESC, "npm_staged_versions"."id" DESC LIMIT ${STAGE_LIST_CHUNK}`,
        ),
      );
    for (const row of chunk) {
      let allowed = decisions.get(row.packageName);
      if (allowed === undefined) {
        allowed = yield* canReview(token, row.packageName);
        decisions.set(row.packageName, allowed);
      }

      if (allowed) {
        visibleIds.push(row.id);
      }
    }

    scanned += chunk.length;
    const last = chunk.at(-1);
    if (chunk.length < STAGE_LIST_CHUNK || last === undefined) {
      break;
    }

    cursor = { createdAt: last.createdAt, id: last.id };
  }

  const pageIds = visibleIds.slice(page * perPage, (page + 1) * perPage);
  const rows =
    pageIds.length === 0
      ? []
      : yield* database.query('staging.listPage', (db) =>
          Sql.readRows(
            stagedVersions,
            db`SELECT *
FROM "npm_staged_versions"
WHERE "npm_staged_versions"."id" IN ${Sql.list(pageIds)}`,
          ),
        );
  const byId = new Map(rows.map((row) => [row.id, row]));
  return {
    items: pageIds.flatMap((id) => {
      const row = byId.get(id);
      return row === undefined ? [] : [toStagedVersion(row)];
    }),
    page,
    perPage,
    total: visibleIds.length,
  };
});

/**
 * Loads one staged version the token may review.
 */
export const getStagedVersion = Effect.fn('getStagedVersion')(function* (
  token: AuthToken,
  id: string,
) {
  return toStagedVersion(yield* requireStagedVersion(token, id));
});

/**
 * Opens the staged tarball for review.
 */
export const getStagedTarball = Effect.fn('getStagedTarball')(function* (
  token: AuthToken,
  id: string,
) {
  const row = yield* requireStagedVersion(token, id);
  const storage = yield* ObjectStorage;
  const object = yield* storage.get(row.tarballR2Key);
  if (object === null) {
    return yield* RegistryError.create(
      500,
      'storage_error',
      'staged tarball object missing',
      'E_STORAGE_FAILED',
    );
  }

  return { object, row };
});

/**
 * Discards a staged version without publishing it.
 */
export const deleteStagedVersion = Effect.fn('deleteStagedVersion')(function* (
  token: AuthToken,
  id: string,
  actor: ManagementActor,
) {
  const row = yield* requireStagedVersion(token, id);
  yield* requireHumanReviewer(token);
  yield* removeStagedVersion(row, actor, 'npm.package.stage.delete');
});

/**
 * Reports where one exact version stands, for publishers of the package.
 *
 * Failed publish attempts never existed from npm's point of view, so they are reported as not found
 * along with unknown versions and denied callers.
 */
export const getVersionStatus = Effect.fn('getVersionStatus')(function* (
  token: AuthToken,
  packageName: string,
  version: string,
) {
  if (!(yield* canReview(token, packageName))) {
    return yield* RegistryError.notFound(VERSION_NOT_FOUND);
  }

  const database = yield* Database;
  const cutoff = (yield* unixSeconds) - STAGED_VERSION_TTL_SECONDS;
  const [published, staged] = yield* Effect.all(
    [
      database.query('staging.versionStatus', (db) =>
        Sql.first(
          { status: packageVersions.fields.status },
          db`SELECT "npm_package_versions"."status"
FROM "npm_package_versions"
INNER JOIN "npm_packages" ON "npm_packages"."name" = "npm_package_versions"."package_name"
WHERE (("npm_packages"."normalized_name" = ${packageName.toLowerCase()}) AND ("npm_package_versions"."version" = ${version})) LIMIT ${1}`,
        ),
      ),
      database.query('staging.stagedStatus', (db) =>
        Sql.first(
          { id: stagedVersions.fields.id },
          db`SELECT "npm_staged_versions"."id"
FROM "npm_staged_versions"
WHERE (("npm_staged_versions"."package_name" = ${packageName.toLowerCase()}) AND ("npm_staged_versions"."version" = ${version}) AND ("npm_staged_versions"."created_at" >= ${cutoff})) LIMIT ${1}`,
        ),
      ),
    ],
    { concurrency: 1 },
  );
  const status = versionLifecycleStatus(published?.status, staged !== undefined);
  if (status === null) {
    return yield* RegistryError.notFound(VERSION_NOT_FOUND);
  }

  return { packageName, version, status };
});

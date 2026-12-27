import { auditLogs, generatePrefixedId, packages } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { revisionForVisibility } from '@tarlane/npm/registry';
import { Effect } from 'effect';

import { RegistryError } from '../runtime/errors.ts';
import { unixSeconds } from '../runtime/time.ts';

/**
 * Package-level read visibility.
 *
 * Public packages may be read without authentication, while private packages require the existing
 * token authorization checks.
 */
export type PackageVisibility = 'public' | 'private';

/**
 * Input accepted by the package visibility mutation helper.
 *
 * Routes provide the package name to update, the target visibility, and the audit metadata captured
 * from the authenticated request.
 */
export type SetPackageVisibilityInput = {
  /**
   * Canonical npm package name after route or document normalization.
   */
  packageName: string;

  /**
   * Public/private visibility to store.
   */
  visibility: PackageVisibility;

  /**
   * Token that made the change, or null for a change made by the system. Recorded on the audit
   * event.
   */
  tokenId: string | null;

  /**
   * Audit actor stored with registry mutation events.
   */
  actor?: string | null;

  /**
   * Optional hash of caller IP for privacy-preserving audit trails.
   */
  ipAddress?: string | null;

  /**
   * User-Agent string captured for audit context when available.
   */
  userAgent?: string | null;
};

/**
 * Validates and normalizes an explicit npm publish access value.
 *
 * Missing access keeps npm's historical private behavior for this low-level validator; publish
 * defaulting by package scope is handled separately.
 */
export function validatePublishAccess(
  value: unknown,
): Effect.Effect<PackageVisibility, RegistryError> {
  if (value === undefined || value === null) {
    return Effect.succeed('private');
  }

  if (value === 'public') {
    return Effect.succeed('public');
  }

  if (value === 'private' || value === 'restricted') {
    return Effect.succeed('private');
  }

  return Effect.fail(
    RegistryError.create(
      400,
      'publish_invalid',
      'package access must be public, private, or restricted',
      'E_PUBLISH_INVALID',
    ),
  );
}

/**
 * Resolves the visibility for a publish request.
 *
 * Explicit `access` values use npm-compatible validation, while omitted access defaults unscoped
 * packages to public and scoped packages to private.
 */
export function resolvePublishVisibility(
  packageName: string,
  access: unknown,
): Effect.Effect<PackageVisibility, RegistryError> {
  if (access !== undefined && access !== null) {
    return validatePublishAccess(access);
  }

  return Effect.succeed(packageName.startsWith('@') ? 'private' : 'public');
}

/**
 * Loads the current package visibility from D1.
 *
 * The lookup uses `normalized_name` so callers can pass the normalized route package name and
 * receive `null` when the package does not exist.
 */
export const getPackageVisibility = Effect.fn('getPackageVisibility')(function* (
  packageName: string,
) {
  const database = yield* Database;
  const row = yield* database.query('packages.visibility', (db) =>
    Sql.first(
      { visibility: packages.fields.visibility },
      db`SELECT "npm_packages"."visibility"
FROM "npm_packages"
WHERE "npm_packages"."normalized_name" = ${normalizePackageName(packageName)} LIMIT ${1}`,
    ),
  );
  return row?.visibility ?? null;
});

/**
 * Checks whether a package can be read without authentication.
 *
 * Missing packages are treated as non-public so callers can continue through their normal not-found
 * or private authorization paths.
 */
export function isPackagePublic(packageName: string) {
  return getPackageVisibility(packageName).pipe(
    Effect.map((visibility) => visibility === 'public'),
  );
}

/**
 * Updates package visibility and records an audit event. A change also gives the package a new
 * revision, so followers of the change feed hear about it.
 *
 * Access routes use this helper after authorization has been checked; the helper only performs the
 * domain mutation and durable event insertion.
 */
export const setPackageVisibility = Effect.fn('setPackageVisibility')(function* (
  input: SetPackageVisibilityInput,
) {
  const database = yield* Database;
  const now = yield* unixSeconds;
  const normalizedName = normalizePackageName(input.packageName);
  const eventId = generatePrefixedId('evt');

  const [updatedPackages, insertedEvents] = yield* database.query('packages.setVisibility', (db) =>
    Sql.batch(db, [
      Sql.rows(
        { name: packages.fields.name },
        db`UPDATE "npm_packages" SET "visibility" = ${input.visibility}, "metadata_rev" = ${revisionForVisibility(input.visibility)}, "updated_at" = ${now}
WHERE "npm_packages"."normalized_name" = ${normalizedName}
RETURNING "name"`,
      ),
      Sql.rows(
        { id: auditLogs.fields.id },
        db`INSERT INTO "audit_logs" ("id", "event_type", "actor_type", "actor_user_id", "actor_token_id", "actor_token_kind", "actor_token_ref", "actor_label", "target_type", "target_id", "artifact_kind", "artifact_name", "artifact_reference", "ip_address", "user_agent", "payload_json", "created_at")
SELECT ${eventId} AS "id",
  ${'npm.package.visibility.changed'} AS "eventType",
  ${input.tokenId === null ? 'system' : 'token'} AS "actorType",
  ${null} AS "actorUserId",
  ${input.tokenId} AS "actorTokenId",
  ${input.tokenId === null ? null : 'npm'} AS "actorTokenKind",
  ${input.tokenId} AS "actorTokenRef",
  ${input.actor ?? input.tokenId} AS "actorLabel",
  ${'artifact'} AS "targetType",
  "npm_packages"."name" AS "targetId",
  ${'npm_package'} AS "artifactKind",
  "npm_packages"."name" AS "artifactName",
  ${null} AS "artifactReference",
  ${input.ipAddress ?? null} AS "ipAddress",
  ${input.userAgent ?? null} AS "userAgent",
  ${JSON.stringify({ visibility: input.visibility })} AS "payloadJson",
  ${now} AS "createdAt"
FROM "npm_packages"
WHERE "npm_packages"."normalized_name" = ${normalizedName}
RETURNING "id"`,
      ),
    ]),
  );
  return yield* requireVisibilityWritten(updatedPackages.length, insertedEvents.length);
});

/**
 * Fails when the visibility batch wrote nothing, because the package does not exist, and dies when
 * it wrote something other than one package row and one audit event, because the batch is then
 * inconsistent.
 */
const requireVisibilityWritten = Effect.fnUntraced(function* (
  updatedCount: number,
  insertedEventCount: number,
): Effect.fn.Return<undefined, RegistryError> {
  if (updatedCount === 0 && insertedEventCount === 0) {
    return yield* RegistryError.create(
      404,
      'not_found',
      'package not found',
      'E_PACKAGE_NOT_FOUND',
    );
  }

  if (updatedCount !== 1 || insertedEventCount !== 1) {
    return yield* Effect.die(
      new Error('Package visibility update did not write exactly one audit event.'),
    );
  }

  return undefined;
});

/**
 * Lowercases a package name the way `packages.normalizedName` stores it, so lookups match whatever
 * case the client used.
 */
function normalizePackageName(packageName: string): string {
  return packageName.toLowerCase();
}

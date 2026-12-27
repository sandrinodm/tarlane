import type { DatabaseClient, DatabaseError } from '@tarlane/db/d1';
import type { JsonObject } from '@tarlane/npm';
import type { StorageError } from '@tarlane/storage';

import { generatePrefixedId, stagedVersions, tokens } from '@tarlane/db';
import { Database, isUniqueConstraintViolation } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { parsePackageName } from '@tarlane/npm';
import { isRevisionConflict } from '@tarlane/npm/registry';
import { ObjectStorage } from '@tarlane/storage';
import { Cause, DateTime, Effect, Schema } from 'effect';

import type { AuthToken } from '../../auth/tokens.ts';
import type { ManagementActor } from '../management/index.ts';
import type { PublishOrganization } from '../organizations.ts';
import type { ParsedPublishJsonObject, ParsedPublishJsonValue } from '../publish/json-values.ts';
import type { StoredPublishTarball } from '../publish/tarball-storage.ts';

import { canPerformPackageAction } from '../../auth/tokens.ts';
import { RegistryError } from '../../runtime/errors.ts';
import { isJsonRecord } from '../../runtime/json.ts';
import { unixSeconds } from '../../runtime/time.ts';

/**
 * A staged version in npm's `StagePackageVersion` response shape.
 */
export type StagedVersion = {
  /**
   * Staged version id.
   */
  id: string;

  /**
   * Package name the version is staged for.
   */
  packageName: string;

  /**
   * Staged semver version.
   */
  version: string;

  /**
   * Dist-tag applied on approval.
   */
  tag: string;

  /**
   * ISO timestamp when the version was staged.
   */
  createdAt: string;

  /**
   * Label of the token that staged the version.
   */
  actor: string | null;

  /**
   * Whether a person or a trusted publishing session staged the version.
   */
  actorType: 'user' | 'automation';

  /**
   * Requested access level.
   */
  access: 'public' | 'private';

  /**
   * SHA-1 of the staged tarball.
   */
  shasum: string;

  /**
   * Lifecycle status; staged versions are ready for review immediately.
   */
  status: 'staged';
};

/**
 * Lifecycle status npm reports for one exact package version.
 */
export type VersionLifecycleStatus = 'published' | 'validating' | 'staged' | 'deleted';

/**
 * Stored staged version row.
 */
export type StagedVersionRow = typeof stagedVersions.Type;

/**
 * How long a staged version may wait for review before it expires. Enforced at read/approval time
 * as well as during scheduled cleanup sweeps.
 */
export const STAGED_VERSION_TTL_SECONDS = 30 * 24 * 60 * 60;

/**
 * Milliseconds in one second, for converting the Unix-second timestamps D1 stores.
 */
const MILLIS_PER_SECOND = 1000;

/**
 * Encoder serializing JSON payloads without calling global `JSON.stringify` in Effect code.
 */
export const encodeStagedJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * Structural guard matching {@link RegistryError} values.
 */
export const isRegistryError = Schema.is(RegistryError);

/**
 * Checks that an admin approver is an active administrator distinct from the user who staged the
 * version. Fails closed when the approver is not an active admin or when the staging token or its
 * owner is unknown.
 */
export const isOtherAdmin = Effect.fnUntraced(function* (
  approver: AuthToken,
  stagedByTokenId: string | null,
) {
  if (approver.ownerRole !== 'admin' || approver.ownerUserId === null || stagedByTokenId === null) {
    return false;
  }

  const database = yield* Database;
  const stager = yield* database.query('staging.stagerOwner', (db) =>
    Sql.first(
      { ownerUserId: tokens.fields.ownerUserId },
      db`SELECT "npm_tokens"."owner_user_id" AS "ownerUserId"
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${stagedByTokenId} LIMIT ${1}`,
    ),
  );
  return stager !== undefined && stager.ownerUserId !== approver.ownerUserId;
});

/**
 * Replaces the validated document's one tarball field for storage or revalidation.
 */
export function withStagedTarballData(
  document: unknown,
  data: StoredPublishTarball | null,
): ParsedPublishJsonObject | null {
  if (!isJsonRecord(document) || !isJsonRecord(document._attachments)) {
    return null;
  }

  const attachments = document._attachments;
  const tarballName = Object.keys(attachments).find((name) => name.endsWith('.tgz'));
  if (tarballName === undefined) {
    return null;
  }

  const tarballEntry = attachments[tarballName];
  if (!isJsonRecord(tarballEntry)) {
    return null;
  }

  const updatedTarballEntries: Array<[string, ParsedPublishJsonValue]> = Object.entries(
    tarballEntry,
  )
    .filter(([key]) => key !== 'data')
    .map(([key, value]): [string, ParsedPublishJsonValue] => [key, toParsedValue(value)]);
  updatedTarballEntries.push(['data', data]);

  const updatedAttachmentsEntries: Array<[string, ParsedPublishJsonValue]> = Object.entries(
    attachments,
  ).map(([key, value]): [string, ParsedPublishJsonValue] => [
    key,
    key === tarballName ? Object.fromEntries(updatedTarballEntries) : toParsedValue(value),
  ]);

  const updatedDocumentEntries: Array<[string, ParsedPublishJsonValue]> = Object.entries(
    document,
  ).map(([key, value]): [string, ParsedPublishJsonValue] => [
    key,
    key === '_attachments' ? Object.fromEntries(updatedAttachmentsEntries) : toParsedValue(value),
  ]);
  return Object.fromEntries(updatedDocumentEntries);
}

/**
 * Normalizes a `Schema.Json` value into the mutable {@link ParsedPublishJsonValue} representation.
 */
function toParsedValue(value: Schema.Json): ParsedPublishJsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(toParsedValue);
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, entry]): [string, ParsedPublishJsonValue] => [
      key,
      toParsedValue(entry),
    ]),
  );
}

/**
 * Reports an unreadable staged publish document without exposing storage details.
 */
export function stagedDocumentUnreadable(): RegistryError {
  return RegistryError.create(
    500,
    'storage_error',
    'staged document object unreadable',
    'E_STORAGE_FAILED',
  );
}

/**
 * Maps stored publish and staging state onto npm's lifecycle statuses.
 */
export function versionLifecycleStatus(
  published: 'publishing' | 'active' | 'failed' | 'yanked' | undefined,
  staged: boolean,
): VersionLifecycleStatus | null {
  if (published === 'active') {
    return 'published';
  }

  if (published === 'publishing') {
    return 'validating';
  }

  if (published === 'yanked') {
    return 'deleted';
  }

  return staged ? 'staged' : null;
}

/**
 * Loads an unexpired staged version, hiding it from tokens that cannot publish its package.
 */
export const requireStagedVersion = Effect.fnUntraced(function* (token: AuthToken, id: string) {
  const database = yield* Database;
  const now = yield* unixSeconds;
  const row = yield* database.query('staging.find', (db) =>
    Sql.readFirst(
      stagedVersions,
      db`SELECT *
FROM "npm_staged_versions"
WHERE (("npm_staged_versions"."id" = ${id}) AND ("npm_staged_versions"."created_at" >= ${now - STAGED_VERSION_TTL_SECONDS})) LIMIT ${1}`,
    ),
  );
  if (row === undefined || !(yield* canReview(token, row.packageName))) {
    return yield* RegistryError.notFound('staged version not found');
  }

  return row;
});

/**
 * Checks whether a token can see staged versions of a package: publishers and maintainers, plus
 * trusted publishing sessions allowed to stage it.
 */
export const canReview = Effect.fnUntraced(function* (token: AuthToken, packageName: string) {
  const parsed = parsePackageName(packageName);
  return (
    parsed !== null &&
    (yield* canPerformPackageAction(
      token,
      parsed.name,
      parsed.scope,
      token.kind === 'oidc_session' ? 'stage' : 'manage',
    ))
  );
});

/**
 * Refuses trusted publishing session tokens for approval decisions.
 */
export function requireHumanReviewer(token: AuthToken): Effect.Effect<void, RegistryError> {
  return token.kind === 'oidc_session'
    ? Effect.fail(
        RegistryError.forbidden(
          'trusted publishing sessions cannot approve or delete staged versions',
        ),
      )
    : Effect.void;
}

/**
 * Builds the statement that releases a package name reserved by staging once nothing uses it.
 *
 * Only an untouched placeholder is deleted: no published or staged version, no chosen visibility,
 * no publish policy, and no member or workload grant (grants cascade with the row). Anything an
 * administrator configured on the package is kept for the next version.
 */
export function deleteUnusedPlaceholder(db: DatabaseClient, packageName: string) {
  return db`DELETE FROM "npm_packages"
WHERE (("npm_packages"."name" = ${packageName})
  AND ("npm_packages"."visibility_pending" = 1)
  AND ("npm_packages"."publish_requires_tfa" = 0)
  AND ("npm_packages"."automation_token_overrides_tfa" = 0)
  AND (NOT EXISTS (SELECT 1 FROM "npm_package_versions" WHERE "npm_package_versions"."package_name" = "npm_packages"."name"))
  AND (NOT EXISTS (SELECT 1 FROM "npm_staged_versions" WHERE "npm_staged_versions"."package_name" = "npm_packages"."name"))
  AND (NOT EXISTS (SELECT 1 FROM "npm_publish_grants" WHERE "npm_publish_grants"."package_name" = "npm_packages"."name"))
  AND (NOT EXISTS (SELECT 1 FROM "npm_workload_grants" WHERE "npm_workload_grants"."package_name" = "npm_packages"."name")))`;
}

/**
 * Builds the statements that release a version held by an expired staged row, with the audit event
 * the scheduled cleanup writes. The delete returns the staged R2 keys, which are deleted once the
 * batch commits. An unexpired row is never touched.
 */
export function expireStagedVersion(
  db: DatabaseClient,
  target: { packageName: string; version: string },
  now: number,
) {
  const expired = sql`"npm_staged_versions"."package_name" = ${target.packageName}
  AND "npm_staged_versions"."version" = ${target.version}
  AND "npm_staged_versions"."created_at" < ${now - STAGED_VERSION_TTL_SECONDS}`;
  return [
    db`INSERT INTO "audit_logs" ("id", "event_type", "actor_type", "target_type", "target_id", "artifact_kind", "artifact_name", "artifact_reference", "payload_json", "created_at")
SELECT ${generatePrefixedId('evt')}, 'npm.package.stage.expire', 'system', 'artifact', "package_name", 'npm_package', "package_name", "version",
  json_object('stageId', "id", 'ttlSeconds', CAST(${STAGED_VERSION_TTL_SECONDS} AS INTEGER)), ${now}
FROM "npm_staged_versions"
WHERE ${expired}`,
    Sql.rows(
      {
        documentR2Key: stagedVersions.fields.documentR2Key,
        tarballR2Key: stagedVersions.fields.tarballR2Key,
      },
      db`DELETE FROM "npm_staged_versions"
WHERE ${expired}
RETURNING "document_r2_key" AS "documentR2Key", "tarball_r2_key" AS "tarballR2Key"`,
    ),
  ] as const;
}

/**
 * Builds the guards that abort staging when, since the checks, the version was published or the
 * owning organization was archived.
 */
export function stageGuards(
  db: DatabaseClient,
  target: { packageName: string; version: string },
  organization: PublishOrganization | null,
) {
  const versionGuard = db`INSERT INTO "npm_batch_guards" ("reason")
SELECT 'version_exists' WHERE EXISTS (
  SELECT 1 FROM "npm_package_versions"
  WHERE "package_name" = ${target.packageName} AND "version" = ${target.version}
)`;
  return organization === null
    ? [versionGuard]
    : [
        db`INSERT INTO "npm_batch_guards" ("reason")
SELECT 'organization' WHERE NOT EXISTS (
  SELECT 1 FROM "npm_organizations" WHERE "id" = ${organization.id} AND "status" = 'active'
)`,
        versionGuard,
      ];
}

/**
 * Deletes a staged version row, releases the package name when staging only reserved it, and
 * deletes the staged R2 objects.
 */
export const removeStagedVersion = Effect.fnUntraced(function* (
  row: StagedVersionRow,
  actor: ManagementActor,
  eventType: string,
) {
  const database = yield* Database;
  const now = yield* unixSeconds;
  yield* database.query('staging.remove', (db) =>
    Sql.batch(db, [
      db`DELETE FROM "npm_staged_versions"
WHERE "npm_staged_versions"."id" = ${row.id}`,
      deleteUnusedPlaceholder(db, row.packageName),
      db`INSERT INTO "audit_logs" ${db.insert(
        auditRow({
          actor,
          packageName: row.packageName,
          version: row.version,
          eventType,
          now,
          payload: { stageId: row.id },
        }),
      )}`,
    ]),
  );
  const storage = yield* ObjectStorage;
  yield* storage.deleteQuietly([row.documentR2Key, row.tarballR2Key]);
});

/**
 * Converts a stored row into npm's response shape.
 */
export function toStagedVersion(row: StagedVersionRow): StagedVersion {
  return {
    id: row.id,
    packageName: row.packageName,
    version: row.version,
    tag: row.tag,
    createdAt: DateTime.formatIso(DateTime.makeUnsafe(row.createdAt * MILLIS_PER_SECOND)),
    actor: row.actorLabel,
    actorType: row.actorType,
    access: row.access,
    shasum: row.shasum,
    status: 'staged',
  };
}

/**
 * Builds a staging audit row attributed to the calling token.
 */
export function auditRow(options: {
  actor: ManagementActor;
  packageName: string;
  version: string;
  eventType: string;
  now: number;
  payload: JsonObject;
}) {
  const { actor, packageName, version, eventType, now, payload } = options;
  return {
    id: generatePrefixedId('evt'),
    eventType,
    actorType: 'token' as const,
    actorTokenId: actor.tokenId,
    actorLabel: actor.label,
    targetType: 'artifact' as const,
    targetId: packageName,
    artifactKind: 'npm_package' as const,
    artifactName: packageName,
    artifactReference: version,
    ipAddress: actor.ipAddress,
    userAgent: actor.userAgent,
    payloadJson: encodeStagedJson(payload),
    createdAt: now,
  };
}

/**
 * Whether a failed staging upload provably wrote no staged row.
 *
 * A failed put means the batch never ran, and a unique-constraint violation or a tripped guard
 * aborts the whole batch. Any other database failure (D1 reports a lost connection after commit the
 * same way as a rejected statement), an interruption or a defect leaves the outcome unknown, so it
 * never counts as proof.
 */
export function provesNothingStaged(cause: Cause.Cause<StorageError | DatabaseError>): boolean {
  return (
    cause.reasons.length > 0 &&
    cause.reasons.every(
      (reason) =>
        Cause.isFailReason(reason) &&
        (reason.error._tag === 'StorageError' ||
          isUniqueConstraintViolation(reason.error) ||
          isRevisionConflict(reason.error.cause)),
    )
  );
}

/**
 * Builds npm's 409 for a version that is already published or staged.
 */
export function versionExists(): RegistryError {
  return RegistryError.create(
    409,
    'conflict',
    'package version already exists or is staged',
    'E_VERSION_EXISTS',
  );
}

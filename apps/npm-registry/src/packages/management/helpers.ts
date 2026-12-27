import type { DatabaseClient, DatabaseError } from '@tarlane/db/d1';
import type { JsonObject, JsonValue } from '@tarlane/npm';

import { generatePrefixedId, packages, packageVersions } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { jsonValue } from '@tarlane/npm';
import { isRevisionConflict } from '@tarlane/npm/registry';
import { Effect, Schema } from 'effect';

import type { PackageChangeEvent } from '../change-events.ts';
import type { ManagementActor } from './index.ts';

import { RegistryError } from '../../runtime/errors.ts';
import { parseJsonRecord } from '../../runtime/json.ts';
import { changeEventFields } from '../change-events.ts';

/**
 * Encoder serializing JSON payloads without calling global `JSON.stringify` in Effect code.
 */
export const encodeManagementJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * Package row fields needed by management mutations.
 */
export type ManagedPackage = {
  /**
   * Stored package name.
   */
  name: string;

  /**
   * Current metadata revision.
   */
  metadataRev: string;
};

/**
 * Loads the package row and checks the revision npm read before writing.
 */
export const requireRevision = Effect.fnUntraced(function* (packageName: string, rev: string) {
  const packageRow = yield* requirePackage(packageName);
  if (rev !== packageRow.metadataRev) {
    return yield* revisionConflict();
  }

  return packageRow;
});

/**
 * Loads the package row or fails with npm's not-found error.
 */
export const requirePackage = Effect.fnUntraced(function* (packageName: string) {
  const database = yield* Database;
  const row: ManagedPackage | undefined = yield* database.query('management.package', (db) =>
    Sql.first(
      { name: packages.fields.name, metadataRev: packages.fields.metadataRev },
      db`SELECT "npm_packages"."name", "npm_packages"."metadata_rev" AS "metadataRev"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageName} LIMIT ${1}`,
    ),
  );
  if (row === undefined) {
    return yield* RegistryError.notFound('package not found');
  }

  return row;
});

/**
 * Lists a package's active versions, oldest first.
 */
export const activeVersions = Effect.fnUntraced(function* (packageName: string) {
  const database = yield* Database;
  return yield* database.query('management.activeVersionList', (db) =>
    Sql.rows(
      { version: packageVersions.fields.version },
      db`SELECT "npm_package_versions"."version"
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${packageName}) AND ("npm_package_versions"."status" = ${'active'}))
ORDER BY "npm_package_versions"."created_at"`,
    ),
  );
});

/**
 * Maps a tripped revision guard to the 409 a client retries. Any other database failure passes
 * through.
 */
export function revisionGuardConflict(
  error: DatabaseError,
): Effect.Effect<never, RegistryError | DatabaseError> {
  return Effect.fail(isRevisionConflict(error.cause) ? revisionConflict() : error);
}

/**
 * Builds the statement that advances the package metadata revision so cached packuments revalidate.
 */
export function bumpRevision(options: {
  db: DatabaseClient;
  packageRow: ManagedPackage;
  metadataRev: string;
  now: number;
  event?: PackageChangeEvent | undefined;
  change?: JsonObject | undefined;
}) {
  const { db, packageRow, metadataRev, now, event, change } = options;
  const values =
    event === undefined
      ? { metadataRev, updatedAt: now }
      : { metadataRev, ...changeEventFields(metadataRev, event, change ?? {}), updatedAt: now };
  return db`UPDATE "npm_packages" SET ${Sql.assignments(values)}
WHERE "npm_packages"."name" = ${packageRow.name}`;
}

/**
 * Builds an audit row for a token-authorized package management change.
 */
export function auditStatement(options: {
  db: DatabaseClient;
  actor: ManagementActor;
  packageName: string;
  reference: string | null;
  eventType: string;
  payload: JsonObject;
  now: number;
}) {
  const { db, actor, packageName, reference, eventType, payload, now } = options;
  return db`INSERT INTO "audit_logs" ${db.insert({
    ...auditRow(actor, packageName, reference),
    id: generatePrefixedId('evt'),
    eventType,
    payloadJson: encodeManagementJson(payload),
    createdAt: now,
  })}`;
}

/**
 * Audit attribution and target fields shared by package management events.
 */
export function auditRow(actor: ManagementActor, packageName: string, reference: string | null) {
  return {
    actorType: 'token' as const,
    actorTokenId: actor.tokenId,
    actorLabel: actor.label,
    targetType: 'artifact' as const,
    targetId: packageName,
    artifactKind: 'npm_package' as const,
    artifactName: packageName,
    artifactReference: reference,
    ipAddress: actor.ipAddress,
    userAgent: actor.userAgent,
  };
}

/**
 * Returns a stored manifest with its deprecation message set or removed.
 */
export function withDeprecated(json: string, message: string | null): JsonObject {
  const parsed = parseJsonRecord(json);
  const entries: Array<[string, JsonValue]> = [];
  if (parsed !== null) {
    for (const [key, value] of Object.entries(parsed)) {
      if (key !== 'deprecated') {
        entries.push([key, jsonValue(value)]);
      }
    }
  }

  if (message !== null) {
    entries.push(['deprecated', message]);
  }

  return Object.fromEntries(entries);
}

/**
 * The 409 for a package that changed since the client read it.
 */
export function revisionConflict(): RegistryError {
  return RegistryError.create(
    409,
    'conflict',
    'package metadata changed; retry',
    'E_REVISION_CONFLICT',
  );
}

/**
 * The publish document names a different package than the route it was sent to.
 */
export function packageNameMismatch(): RegistryError {
  return RegistryError.create(
    400,
    'publish_invalid',
    'package name does not match route',
    'E_PACKAGE_NAME_MISMATCH',
  );
}

/**
 * A new version was published without its tarball attachment.
 */
export function attachmentRequired(): RegistryError {
  return RegistryError.create(
    400,
    'publish_invalid',
    'tarball attachment is required to publish a new version',
    'E_ATTACHMENT_MISSING',
  );
}

/**
 * Builds a 400 failure in the publish validation error family.
 */
export function invalid(reason: string): RegistryError {
  return RegistryError.create(400, 'publish_invalid', reason, 'E_PUBLISH_INVALID');
}

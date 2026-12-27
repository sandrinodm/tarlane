import type { DatabaseClient } from '@tarlane/db/d1';
import type { BatchItem } from '@tarlane/db/sql';
import type { JsonObject, JsonValue } from '@tarlane/npm';

import { attachments, generatePrefixedId, packageVersions } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import {
  replacementPackageFields,
  revisionGuard,
  nextMetadataRevision,
} from '@tarlane/npm/registry';
import { ObjectStorage } from '@tarlane/storage';
import { Effect } from 'effect';

import type { JsonRecord } from '../../runtime/json.ts';
import type { ManagedPackage } from './helpers.ts';
import type { ManagementActor } from './index.ts';

import { isJsonRecord } from '../../runtime/json.ts';
import { unixSeconds } from '../../runtime/time.ts';
import { changeEventFields } from '../change-events.ts';
import { Search } from '../search/index.ts';
import {
  attachmentRequired,
  auditRow,
  auditStatement,
  bumpRevision,
  encodeManagementJson,
  invalid,
  packageNameMismatch,
  requirePackage,
  revisionConflict,
  revisionGuardConflict,
  withDeprecated,
} from './helpers.ts';

/**
 * Reason for a publish document that does not list its versions.
 */
const MISSING_VERSIONS_REASON = 'publish document must include versions';

/**
 * Tarball objects quarantined at once during an unpublish.
 */
const QUARANTINE_CONCURRENCY = 4;

/**
 * Maximum deprecation message length accepted via CLI `npm deprecate`, matching the dashboard
 * `DeprecateSchema` limit.
 */
const MAX_DEPRECATION_MESSAGE_LENGTH = 2048;

/**
 * One version whose deprecation message changes.
 */
type DeprecationChange = {
  /**
   * Version being changed.
   */
  version: string;

  /**
   * New message, or null to remove the deprecation.
   */
  message: string | null;

  /**
   * Stored full manifest JSON.
   */
  manifestJson: string;

  /**
   * Stored abbreviated manifest JSON.
   */
  abbreviatedManifestJson: string;
};

/**
 * Applies the `deprecated` changes from an `npm deprecate` packument.
 *
 * Only deprecation messages are read from the document; every other field is ignored because the
 * stored manifests are the source of truth. An empty message removes the deprecation, matching `npm
 * deprecate pkg@x ""`.
 */
export const applyDeprecations = Effect.fn('applyDeprecations')(function* (
  packageName: string,
  document: JsonRecord,
  actor: ManagementActor,
) {
  if (document.name !== packageName) {
    return yield* packageNameMismatch();
  }

  if (!isJsonRecord(document.versions)) {
    return yield* invalid(MISSING_VERSIONS_REASON);
  }

  const packageRow = yield* requirePackage(packageName);
  if (typeof document._rev === 'string' && document._rev !== packageRow.metadataRev) {
    return yield* revisionConflict();
  }

  const database = yield* Database;
  const stored = yield* database.query('management.activeVersions', (db) =>
    Sql.rows(
      {
        version: packageVersions.fields.version,
        deprecated: packageVersions.fields.deprecated,
        manifestJson: packageVersions.fields.manifestJson,
        abbreviatedManifestJson: packageVersions.fields.abbreviatedManifestJson,
      },
      db`SELECT "npm_package_versions"."version",
  "npm_package_versions"."deprecated",
  "npm_package_versions"."manifest_json" AS "manifestJson",
  "npm_package_versions"."abbreviated_manifest_json" AS "abbreviatedManifestJson"
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${packageName}) AND ("npm_package_versions"."status" = ${'active'}))`,
    ),
  );
  const storedByVersion = new Map(stored.map((row) => [row.version, row]));
  const changes: Array<DeprecationChange> = [];
  for (const [version, manifest] of Object.entries(document.versions)) {
    const current = storedByVersion.get(version);
    if (current === undefined) {
      return yield* attachmentRequired();
    }

    const requested = isJsonRecord(manifest) ? manifest.deprecated : undefined;
    const message = typeof requested === 'string' && requested.length > 0 ? requested : null;
    // The client sends every version back. A stored message may predate the length limit and must
    // not block changes to other versions.
    if (message === current.deprecated) {
      continue;
    }

    if (message !== null && message.length > MAX_DEPRECATION_MESSAGE_LENGTH) {
      return yield* invalid(
        `deprecation message must be at most ${MAX_DEPRECATION_MESSAGE_LENGTH} characters`,
      );
    }

    changes.push({
      version,
      message,
      manifestJson: current.manifestJson,
      abbreviatedManifestJson: current.abbreviatedManifestJson,
    });
  }

  if (changes.length === 0) {
    return 0;
  }

  const now = yield* unixSeconds;
  const statements: Array<BatchItem> = changes.flatMap((change) => [
    database.client`UPDATE "npm_package_versions" SET "deprecated" = ${change.message}, "manifest_json" = ${encodeManagementJson(withDeprecated(change.manifestJson, change.message))}, "abbreviated_manifest_json" = ${encodeManagementJson(
      withDeprecated(change.abbreviatedManifestJson, change.message),
    )}
WHERE (("npm_package_versions"."package_name" = ${packageName}) AND ("npm_package_versions"."version" = ${change.version}))`,
    auditStatement({
      db: database.client,
      actor,
      packageName,
      reference: change.version,
      eventType: 'npm.package.deprecate',
      payload: { version: change.version, message: change.message },
      now,
    }),
  ]);
  const first = changes[0];
  const metadataRev = yield* nextMetadataRevision(packageRow.metadataRev);
  yield* database
    .query('management.deprecate', (db) =>
      Sql.batch(db, [
        revisionGuard(db, packageName, packageRow.metadataRev),
        bumpRevision({
          db,
          packageRow,
          metadataRev,
          now,
          event: first?.message === null ? 'package:undeprecated' : 'package:deprecated',
          change: first === undefined ? undefined : { deprecated: first.version },
        }),
        ...statements,
      ]),
    )
    .pipe(Effect.catchTag('DatabaseError', revisionGuardConflict));
  return changes.length;
});

/**
 * Loads the attachment and README R2 keys for versions being unpublished.
 */
const loadUnpublishR2Keys = Effect.fnUntraced(function* (
  packageName: string,
  versionGroups: Array<Array<string>>,
) {
  const database = yield* Database;
  const attachmentKeys = (yield* Effect.forEach(
    versionGroups,
    (group) =>
      database.query('management.unpublishAttachments', (db) =>
        Sql.rows(
          { r2Key: attachments.fields.r2Key },
          db`SELECT "npm_attachments"."r2_key" AS "r2Key"
FROM "npm_attachments"
WHERE (("npm_attachments"."package_name" = ${packageName}) AND ("npm_attachments"."version" IN ${Sql.list(group)}))`,
        ),
      ),
    { concurrency: 1 },
  )).flat();
  const readmeKeys = (yield* Effect.forEach(
    versionGroups,
    (group) =>
      database.query('management.unpublishReadmes', (db) =>
        Sql.rows(
          { r2Key: packageVersions.fields.readmeR2Key },
          db`SELECT "npm_package_versions"."readme_r2_key" AS "r2Key"
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${packageName}) AND ("npm_package_versions"."version" IN ${Sql.list(group)}) AND ("npm_package_versions"."readme_r2_key" IS NOT NULL))`,
        ),
      ),
    { concurrency: 1 },
  )).flat();
  return [
    ...attachmentKeys.map((row) => row.r2Key),
    ...readmeKeys.flatMap((row) => row.r2Key ?? []),
  ];
});

/**
 * Builds the D1 batch statements that revoke live OIDC sessions scoped to `packageName` (whether
 * minted via a direct package grant or an organization grant) and bump `auth_version` on workloads
 * holding direct or organization grants covering the package.
 */
function revokePackageOidcSessionsStatements(
  db: DatabaseClient,
  packageName: string,
  now: number,
): [BatchItem, BatchItem] {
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
    db`UPDATE "npm_tokens" SET "revoked_at" = ${now}, "updated_at" = ${now}
WHERE ${Sql.and(
      sql`"npm_tokens"."kind" = ${'oidc_session'}`,
      sql`"npm_tokens"."revoked_at" IS NULL`,
      sql`"npm_tokens"."expires_at" > ${now}`,
      Sql.or(
        sql`"npm_tokens"."id" IN (SELECT "npm_token_scopes"."token_id" FROM "npm_token_scopes" WHERE (("npm_token_scopes"."entity" = ${'package'}) AND ("npm_token_scopes"."target" = ${packageName})))`,
        sql`"npm_tokens"."id" IN (SELECT "npm_oidc_session_workloads"."token_id" FROM "npm_oidc_session_workloads" INNER JOIN "npm_workload_grants" ON "npm_workload_grants"."workload_id" = "npm_oidc_session_workloads"."workload_id" WHERE "npm_workload_grants"."package_name" = ${packageName})`,
      ),
    )}`,
    db`UPDATE "workloads" SET "auth_version" = "workloads"."auth_version" + 1
WHERE ${Sql.or(
      sql`"workloads"."id" IN (SELECT "npm_workload_grants"."workload_id" FROM "npm_workload_grants" WHERE (("npm_workload_grants"."package_name" = ${packageName}) OR (${orgWorkloadCondition})))`,
      sql`"workloads"."id" IN (SELECT "npm_oidc_session_workloads"."workload_id" FROM "npm_oidc_session_workloads" INNER JOIN "npm_token_scopes" ON "npm_token_scopes"."token_id" = "npm_oidc_session_workloads"."token_id" WHERE (("npm_token_scopes"."entity" = ${'package'}) AND ("npm_token_scopes"."target" = ${packageName})))`,
    )}`,
  ];
}

/**
 * Builds the `package:unpublish` change payload without conditional spreads.
 */
function buildUnpublishChangePayload(versions: Array<string>): JsonObject {
  const entries: Array<[string, JsonValue]> = [];
  if (versions[0] !== undefined) {
    entries.push(['version', versions[0]]);
  }

  if (versions.length > 1) {
    entries.push(['versions', versions]);
  }

  return Object.fromEntries(entries);
}

/**
 * Unpublishes versions with the dashboard's yank semantics.
 */
export const yankVersions = Effect.fnUntraced(function* (
  packageRow: ManagedPackage,
  versions: Array<string>,
  latest: string | null,
  actor: ManagementActor,
) {
  const database = yield* Database;
  const packageName = packageRow.name;
  const versionGroups = Sql.chunk(versions);
  const r2Keys = yield* loadUnpublishR2Keys(packageName, versionGroups);
  const latestFields = yield* replacementPackageFields(packageName, latest);
  const eventId = generatePrefixedId('evt');
  const now = yield* unixSeconds;
  const metadataRev = yield* nextMetadataRevision(packageRow.metadataRev);
  const event = changeEventFields(
    metadataRev,
    'package:unpublish',
    buildUnpublishChangePayload(versions),
  );
  const latestStatements: Array<BatchItem> =
    latest === null
      ? []
      : [
          database.client`INSERT INTO "npm_dist_tags" ${database.client.insert({ packageName, tag: 'latest', version: latest, createdAt: now, updatedAt: now })}
ON CONFLICT ("package_name", "tag") DO UPDATE SET ${database.client.update({ version: latest, updatedAt: now })}`,
        ];
  const packageUpdateValues = { ...latestFields, metadataRev, ...event, updatedAt: now };

  yield* database
    .query('management.unpublish', (db) =>
      Sql.batch(db, [
        revisionGuard(db, packageName, packageRow.metadataRev),
        ...versionGroups.map(
          (group) =>
            db`DELETE FROM "npm_dist_tags"
WHERE (("npm_dist_tags"."package_name" = ${packageName}) AND ("npm_dist_tags"."version" IN ${Sql.list(group)}))`,
        ),
        ...latestStatements,
        ...versionGroups.map(
          (group) =>
            db`UPDATE "npm_package_versions" SET "status" = ${'yanked'}, "failed_at" = ${now}, "failure_reason" = ${'unpublished by npm client'}
WHERE (("npm_package_versions"."package_name" = ${packageName}) AND ("npm_package_versions"."version" IN ${Sql.list(group)}))`,
        ),
        ...versionGroups.map(
          (group) =>
            db`DELETE FROM "npm_search_tokens"
WHERE (("npm_search_tokens"."package_name" = ${packageName}) AND ("npm_search_tokens"."version" IN ${Sql.list(group)}))`,
        ),
        db`UPDATE "npm_packages" SET ${Sql.assignments(packageUpdateValues)}
WHERE (("npm_packages"."name" = ${packageName}) AND ("npm_packages"."metadata_rev" = ${packageRow.metadataRev}))`,
        ...(latest === null ? revokePackageOidcSessionsStatements(db, packageName, now) : []),
        db`INSERT INTO "audit_logs" ${db.insert({
          ...auditRow(actor, packageName, versions.length === 1 ? (versions[0] ?? null) : null),
          id: eventId,
          eventType: 'npm.package.unpublish',
          payloadJson: encodeManagementJson({
            versions,
            quarantinePrefix: `quarantine/${eventId}/`,
            r2Keys,
          }),
          createdAt: now,
        })}`,
      ]),
    )
    .pipe(Effect.catchTag('DatabaseError', revisionGuardConflict));
  yield* quarantineObjects(eventId, r2Keys);
  const search = yield* Search;
  yield* search.reindex(packageName);
});

/**
 * Moves unpublished objects under `quarantine/{event id}/`.
 */
const quarantineObjects = Effect.fnUntraced(function* (eventId: string, r2Keys: Array<string>) {
  const storage = yield* ObjectStorage;
  yield* Effect.forEach(
    r2Keys,
    (r2Key) =>
      Effect.gen(function* () {
        const object = yield* storage.get(r2Key);
        if (object === null) {
          return;
        }

        yield* storage.put(
          `quarantine/${eventId}/${r2Key}`,
          object.body,
          object.httpMetadata === undefined ? undefined : { httpMetadata: object.httpMetadata },
        );
        yield* storage.delete(r2Key);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning('unpublished object quarantine failed', cause).pipe(
            Effect.annotateLogs({ event: 'npm.unpublish.quarantine_failed', r2Key }),
          ),
        ),
      ),
    { concurrency: QUARANTINE_CONCURRENCY, discard: true },
  );
});

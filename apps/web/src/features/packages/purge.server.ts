import type { Insert } from '@tarlane/db';
import type { DatabaseClient } from '@tarlane/db/d1';
import type { Fragment } from '@tarlane/db/sql';

import { prefixedId } from '@/server/ids.server.ts';
import { decodeInput } from '@/server/runtime/bridge.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { nowSeconds } from '@/server/utils.server.ts';
import { auditLogs } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { replacementPackageFields, revisionGuard } from '@tarlane/npm/registry';
import { ObjectStorage } from '@tarlane/storage';
import { Effect, Schema } from 'effect';
import { csv } from 'effect/sql/Statement';

import { removalFailure, notFound, packageNotFound } from './errors.server.ts';
import { PurgeSchema } from './inputs.server.ts';
import { reindexPackage, unpublishChange } from './metadata.server.ts';
import { loadPackageForMutation, revokePackageOidcSessionsStatements } from './queries.server.ts';
import { findReplacementLatest } from './yank.server.ts';

/**
 * How many R2 deletes of a purge run at the same time.
 */
const R2_DELETE_CONCURRENCY = 8;

/**
 * Executes the atomic D1 batch that deletes package metadata and captures the purge audit row.
 */
const runPurgeBatch = Effect.fnUntraced(function* (input: {
  readonly data: {
    readonly packageName: string;
    readonly version: string | null;
    readonly reason: string;
  };
  readonly eventId: string;
  readonly user: { readonly id: string; readonly email: string };
  readonly now: number;
  readonly snapshot: { metadataRev: string; latestVersion: string | null };
  readonly metadataChange: Effect.Success<ReturnType<typeof unpublishChange>> | undefined;
}) {
  const { data, eventId, user, now, metadataChange } = input;
  const { packageName, version } = data;
  const database = yield* Database;
  const { snapshot } = input;
  const removesLatest = version !== null && snapshot.latestVersion === version;
  const replacementLatest = removesLatest
    ? yield* findReplacementLatest(packageName, [version])
    : null;
  const latestFields = removesLatest
    ? yield* replacementPackageFields(packageName, replacementLatest).pipe(Effect.orDie)
    : {};
  const results = yield* database
    .query('npmPackages.purgeBatch', (client) =>
      Sql.batch(client, [
        capturePurgeAudit(client, data, { eventId, user, now }),
        ...(version === null ? [] : [revisionGuard(client, packageName, snapshot.metadataRev)]),
        client`DELETE FROM "npm_dist_tags"
WHERE ${Sql.and(sql`"npm_dist_tags"."package_name" = ${packageName}`, version === null ? undefined : sql`"npm_dist_tags"."version" = ${version}`)}`,
        // Like a yank, re-point latest at the newest remaining version.
        ...(replacementLatest === null
          ? []
          : [
              client`INSERT INTO "npm_dist_tags" ("package_name", "tag", "version", "created_at", "updated_at")
SELECT ${packageName}, ${'latest'}, ${replacementLatest}, ${now}, ${now}
WHERE EXISTS (SELECT 1 FROM "audit_logs" WHERE "audit_logs"."id" = ${eventId})
ON CONFLICT ("package_name", "tag") DO NOTHING`,
            ]),
        client`DELETE FROM "npm_attachments"
WHERE ${Sql.and(sql`"npm_attachments"."package_name" = ${packageName}`, version === null ? undefined : sql`"npm_attachments"."version" = ${version}`)}`,
        client`DELETE FROM "npm_package_versions"
WHERE ${Sql.and(sql`"npm_package_versions"."package_name" = ${packageName}`, version === null ? undefined : sql`"npm_package_versions"."version" = ${version}`)}`,
        client`DELETE FROM "npm_search_tokens"
WHERE ${Sql.and(sql`"npm_search_tokens"."package_name" = ${packageName}`, version === null ? undefined : sql`"npm_search_tokens"."version" = ${version}`)}`,
        client`DELETE FROM "npm_hook_deliveries"
WHERE (("npm_hook_deliveries"."package_name" = ${packageName}) AND (EXISTS (SELECT 1 FROM "audit_logs" WHERE "audit_logs"."id" = ${eventId})))`,
        ...(version === null
          ? [
              client`DELETE FROM "npm_staged_versions"
WHERE "npm_staged_versions"."package_name" = ${packageName}`,
              ...purgeGrantStatements(client, packageName, { eventId, user, now }),
            ]
          : revokePackageOidcSessionsStatements(client, packageName, {
              now,
              eventId,
              requireNoActiveVersions: true,
            })),
        metadataChange === undefined
          ? client`DELETE FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageName}`
          : client`UPDATE "npm_packages" SET ${Sql.assignments({
              ...latestFields,
              ...metadataChange,
              updatedAt: now,
            })}
WHERE (("npm_packages"."name" = ${packageName}) AND (EXISTS (SELECT 1 FROM "audit_logs" WHERE "audit_logs"."id" = ${eventId})))`,
      ]),
    )
    .pipe(Effect.catchTag('DatabaseError', removalFailure));
  return results[0][0];
});

/**
 * Permanently purges one package version or an entire package.
 *
 * Administrators only. The metadata change, the cascaded grant audit rows and the purge audit row
 * are one D1 batch; R2 objects are deleted afterwards, each delete attempted and each failure
 * recorded in the audit row and the result rather than failing the purge. The search index is
 * rebuilt last, and a failure there is only logged: the purged version already left the index in
 * the batch.
 */
export const purgePackageHandler = Effect.fn('npmPackages.purgePackageHandler')(function* (
  input: unknown,
) {
  const data = yield* decodeInput(PurgeSchema)(input);
  const user = yield* (yield* CurrentUser).admin;
  const packageRow = yield* loadPackageForMutation(data.packageName);
  if (packageRow === undefined) {
    return yield* packageNotFound();
  }

  const eventId = yield* prefixedId('evt');
  const now = yield* nowSeconds;
  const { packageName, version } = data;
  const metadataChange =
    version === null ? undefined : yield* unpublishChange(packageRow.metadataRev, [version]);
  const audit = yield* runPurgeBatch({
    data,
    eventId,
    user,
    now,
    metadataChange,
    snapshot: packageRow,
  });
  if (audit === undefined) {
    return yield* version === null ? packageNotFound() : notFound('Version not found');
  }

  const rawR2Keys = yield* Schema.decodeEffect(PurgeObjectKeys)(audit.r2Keys).pipe(Effect.orDie);
  const r2Keys = [...new Set(rawR2Keys)];
  const { r2Deleted, r2DeleteFailed } = yield* deletePurgedR2Objects(r2Keys);

  yield* db(
    'auditLogs.recordPurgeResult',
    (client) =>
      client`UPDATE "audit_logs" SET "payload_json" = json_set(
        "audit_logs"."payload_json",
        '$.r2Deleted', json(${JSON.stringify(r2Deleted)}),
        '$.r2DeleteFailed', json(${JSON.stringify(r2DeleteFailed)})
      )
WHERE "audit_logs"."id" = ${eventId}`,
  );
  yield* reindexPackage(packageName).pipe(
    Effect.catchCause((cause) =>
      Effect.logError('search index was not rebuilt after a purge', cause).pipe(
        Effect.annotateLogs({ event: 'npm.package.purge.reindex_failed' }),
      ),
    ),
  );

  return {
    ok: true,
    r2Deleted,
    r2DeleteFailed,
    r2DeletedCount: r2Deleted.length,
    r2DeleteFailedCount: r2DeleteFailed.length,
  };
});

/**
 * JSON list returned by SQLite after capturing the objects removed in a purge.
 */
const PurgeObjectKeys = Schema.fromJsonString(Schema.Array(Schema.String));

/**
 * Records the objects and version rows visible to the delete transaction. The same snapshot
 * supplies the initial audit payload and the R2 cleanup list.
 */
function capturePurgeAudit(
  client: DatabaseClient,
  data: { packageName: string; version: string | null; reason: string },
  context: { eventId: string; user: { id: string; email: string }; now: number },
) {
  const { packageName, version, reason } = data;
  const { eventId, user, now } = context;
  const versionFilter = sql`"npm_package_versions"."package_name" = ${packageName}
    ${version === null ? sql`` : sql`AND "npm_package_versions"."version" = ${version}`}`;
  const attachmentFilter = sql`"npm_attachments"."package_name" = ${packageName}
    ${version === null ? sql`` : sql`AND "npm_attachments"."version" = ${version}`}`;
  const stagedKeys =
    version === null
      ? sql`
    UNION ALL SELECT "npm_staged_versions"."document_r2_key" FROM "npm_staged_versions"
      WHERE "npm_staged_versions"."package_name" = ${packageName}
    UNION ALL SELECT "npm_staged_versions"."tarball_r2_key" FROM "npm_staged_versions"
      WHERE "npm_staged_versions"."package_name" = ${packageName}
  `
      : sql``;
  const versions = sql`SELECT "npm_package_versions"."version" AS version
    FROM "npm_package_versions" WHERE ${versionFilter}
    ORDER BY "npm_package_versions"."created_at", "npm_package_versions"."version"`;
  const keys = sql`SELECT "npm_attachments"."r2_key" AS r2_key FROM "npm_attachments"
      WHERE ${attachmentFilter}
    UNION ALL SELECT "npm_package_versions"."readme_r2_key" FROM "npm_package_versions"
      WHERE ${versionFilter} AND "npm_package_versions"."readme_r2_key" IS NOT NULL
    UNION ALL SELECT "npm_hook_deliveries"."payload_key" FROM "npm_hook_deliveries"
      WHERE "npm_hook_deliveries"."package_name" = ${packageName}
    ${stagedKeys}`;
  const columns = purgeAuditColumns({
    id: sql`${eventId}`,
    eventType: sql`'npm.package.purge'`,
    actorType: sql`'user'`,
    actorUserId: sql`${user.id}`,
    actorLabel: sql`${user.email}`,
    targetType: sql`'artifact'`,
    targetId: sql`${packageName}`,
    artifactKind: sql`'npm_package'`,
    artifactName: sql`${packageName}`,
    artifactReference: sql`${version}`,
    payloadJson: sql`json_object(
      'reason', ${reason},
      'purgedVersions', json((SELECT json_group_array(version) FROM (${versions}))),
      'r2Keys', json((SELECT json_group_array(r2_key) FROM (${keys}))),
      'r2Deleted', json_array(),
      'r2DeleteFailed', json_array()
    )`,
    createdAt: sql`${now}`,
  });
  const targetExists =
    version === null
      ? sql`SELECT 1 FROM "npm_packages" WHERE "npm_packages"."name" = ${packageName}`
      : sql`SELECT 1 FROM "npm_package_versions" WHERE ${versionFilter}`;
  return Sql.rows(
    { r2Keys: Schema.String },
    client`INSERT INTO "audit_logs" ("id", "event_type", "actor_type", "actor_user_id", "actor_token_id", "actor_token_kind", "actor_token_ref", "actor_label", "target_type", "target_id", "artifact_kind", "artifact_name", "artifact_reference", "ip_address", "user_agent", "payload_json", "created_at")
${sql`SELECT ${columns} WHERE EXISTS (${targetExists})`}
RETURNING json_extract("audit_logs"."payload_json", '$.r2Keys') AS "r2Keys"`,
  );
}

/**
 * Audits the grants and revokes linked sessions before deleting the package. Each statement reads
 * the grants in the purge transaction before they cascade.
 */
function purgeGrantStatements(
  client: DatabaseClient,
  packageName: string,
  context: { eventId: string; user: { id: string; email: string }; now: number },
) {
  const { eventId, user, now } = context;
  const base = {
    actorType: sql`'user'`,
    actorUserId: sql`${user.id}`,
    actorLabel: sql`${user.email}`,
    targetType: sql`'artifact'`,
    targetId: sql`${packageName}`,
    artifactKind: sql`'npm_package'`,
    artifactName: sql`${packageName}`,
    createdAt: sql`${now}`,
  };
  const memberAudit = purgeAuditColumns({
    ...base,
    id: sql`${eventId} || ':member:' || "npm_publish_grants"."id"`,
    eventType: sql`'npm.publish_grant.delete'`,
    payloadJson: sql`json_object(
      'grantId', "npm_publish_grants"."id",
      'memberUserId', "npm_publish_grants"."user_id",
      'memberEmail', "users"."email",
      'packageName', "npm_publish_grants"."package_name",
      'organizationId', NULL,
      'organizationScope', NULL,
      'role', "npm_publish_grants"."role",
      'reason', 'package_purged'
    )`,
  });

  const workloadAudit = purgeAuditColumns({
    ...base,
    id: sql`${eventId} || ':workload:' || "npm_workload_grants"."id"`,
    eventType: sql`'npm.workload_grant.delete'`,
    payloadJson: sql`json_object(
      'grantId', "npm_workload_grants"."id",
      'workloadId', "workloads"."id",
      'workloadName', "workloads"."name",
      'provider', "workloads"."provider",
      'packageName', "npm_workload_grants"."package_name",
      'organizationId', NULL,
      'organizationScope', NULL,
      'permission', "npm_workload_grants"."permission",
      'actions', json_object(
        'allowPublish', json(CASE WHEN "npm_workload_grants"."allow_publish" = 1 THEN 'true' ELSE 'false' END),
        'allowStage', json(CASE WHEN "npm_workload_grants"."allow_stage" = 1 THEN 'true' ELSE 'false' END),
        'allowDistTag', json(CASE WHEN "npm_workload_grants"."allow_dist_tag" = 1 THEN 'true' ELSE 'false' END)
      ),
      'reason', 'package_purged'
    )`,
  });
  return [
    client`INSERT INTO "audit_logs" ("id", "event_type", "actor_type", "actor_user_id", "actor_token_id", "actor_token_kind", "actor_token_ref", "actor_label", "target_type", "target_id", "artifact_kind", "artifact_name", "artifact_reference", "ip_address", "user_agent", "payload_json", "created_at")
${sql`
      SELECT ${memberAudit} FROM "npm_publish_grants"
      INNER JOIN "users" ON "users"."id" = "npm_publish_grants"."user_id"
      WHERE "npm_publish_grants"."package_name" = ${packageName}
    `}`,
    client`INSERT INTO "audit_logs" ("id", "event_type", "actor_type", "actor_user_id", "actor_token_id", "actor_token_kind", "actor_token_ref", "actor_label", "target_type", "target_id", "artifact_kind", "artifact_name", "artifact_reference", "ip_address", "user_agent", "payload_json", "created_at")
${sql`
      SELECT ${workloadAudit} FROM "npm_workload_grants"
      INNER JOIN "workloads" ON "workloads"."id" = "npm_workload_grants"."workload_id"
      WHERE "npm_workload_grants"."package_name" = ${packageName}
    `}`,
    ...revokePackageOidcSessionsStatements(client, packageName, {
      now,
      eventId,
      requireNoActiveVersions: false,
    }),
  ] as const;
}

/**
 * Lists audit expressions in the table order expected by insert-select.
 */
function purgeAuditColumns(values: Partial<Record<keyof Insert<typeof auditLogs>, Fragment>>) {
  const byColumn = new Map<string, Fragment | undefined>(Object.entries(values));
  return csv(Object.keys(auditLogs.fields).map((key) => byColumn.get(key) ?? sql`NULL`));
}

/**
 * Deletes the purged R2 objects. Every delete is attempted: a failure is logged and returned in
 * `r2DeleteFailed` with its reason, and does not fail the purge.
 */
const deletePurgedR2Objects = Effect.fnUntraced(function* (r2Keys: ReadonlyArray<string>) {
  const storage = yield* ObjectStorage;
  const failures = yield* Effect.forEach(
    r2Keys,
    (r2Key) =>
      storage
        .delete(r2Key)
        .pipe(Effect.match({ onSuccess: () => undefined, onFailure: (error) => error })),
    { concurrency: R2_DELETE_CONCURRENCY },
  );
  const r2Deleted: Array<string> = [];
  const r2DeleteFailed: Array<{ r2Key: string; reason: string }> = [];
  for (const [index, failure] of failures.entries()) {
    const r2Key = r2Keys[index];
    if (r2Key === undefined) {
      continue;
    }

    if (failure === undefined) {
      r2Deleted.push(r2Key);
    } else {
      // The storage operation only: a driver message is not for the audit row members read, nor
      // for logs.
      const reason = `ObjectStorage.${failure.operation}`;
      r2DeleteFailed.push({ r2Key, reason });
      yield* Effect.logWarning('R2 object delete failed during package purge').pipe(
        Effect.annotateLogs({
          event: 'npm.package.purge.r2_delete_failed',
          r2Key,
          operation: reason,
        }),
      );
    }
  }

  return { r2Deleted, r2DeleteFailed };
});

import { prefixedId } from '@/server/ids.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { nowSeconds } from '@/server/utils.server.ts';
import { auditLogs } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { revisionGuard, replacementPackageFields } from '@tarlane/npm/registry';
import { Effect } from 'effect';

import type { PendingYank } from './quarantine.server.ts';

import { removalFailure } from './errors.server.ts';
import { newestVersion, unpublishChange } from './metadata.server.ts';
import { QUARANTINE_COMPLETE, QUARANTINE_PENDING, quarantineR2Keys } from './quarantine.server.ts';
import {
  loadAttachments,
  loadReadmeKeys,
  loadTargetVersions,
  revokePackageOidcSessionsStatements,
} from './queries.server.ts';

/**
 * Bound parameters of the version status update besides the version list: the three values it sets
 * and the package name it filters on.
 */
const VERSION_STATUS_UPDATE_FIXED_PARAMETERS = 4;

/**
 * Commits a yank in one batch: the metadata change and the audit row that records the quarantine
 * still to do.
 */
export const commitYank = Effect.fnUntraced(function* (
  data: { readonly packageName: string; readonly version: string | null; readonly reason: string },
  user: { readonly id: string; readonly email: string },
  snapshot: { metadataRev: string; latestVersion: string | null },
  versions: Array<string>,
) {
  const eventId = yield* prefixedId('evt');
  const now = yield* nowSeconds;
  const removesLatest =
    snapshot.latestVersion !== null && versions.includes(snapshot.latestVersion);
  const replacementLatest = removesLatest
    ? yield* findReplacementLatest(data.packageName, versions)
    : null;
  const fields = removesLatest
    ? yield* replacementPackageFields(data.packageName, replacementLatest).pipe(Effect.orDie)
    : {};
  const r2Keys = yield* loadYankR2Keys(data.packageName, versions);
  const change = yield* unpublishChange(snapshot.metadataRev, versions);
  const quarantinedR2Keys: Array<string> = [];
  const payload = {
    reason: data.reason,
    yankedVersions: versions,
    r2Keys,
    quarantinedR2Keys,
    quarantine: r2Keys.length === 0 ? QUARANTINE_COMPLETE : QUARANTINE_PENDING,
  };

  const database = yield* Database;
  yield* database
    .query('npmPackages.yankBatch', (client) =>
      Sql.batch(client, [
        revisionGuard(client, data.packageName, snapshot.metadataRev),
        client`INSERT INTO "audit_logs" ${client.insert({
          id: eventId,
          eventType: 'npm.package.yank',
          actorType: 'user',
          actorUserId: user.id,
          actorTokenId: null,
          actorLabel: user.email,
          targetType: 'artifact',
          targetId: data.packageName,
          artifactKind: 'npm_package',
          artifactName: data.packageName,
          artifactReference: data.version,
          ipAddress: null,
          userAgent: null,
          payloadJson: JSON.stringify(payload),
          createdAt: now,
        })}`,
        // Every list below is cut into slices so no statement binds more than D1's 100 parameters.
        ...Sql.chunk(versions, Sql.rowsPerStatement(1, 1)).map(
          (slice) =>
            client`DELETE FROM "npm_dist_tags"
WHERE (("npm_dist_tags"."package_name" = ${data.packageName}) AND ("npm_dist_tags"."version" IN ${Sql.list(slice)}))`,
        ),
        // Like `npm unpublish`, re-point latest at the newest remaining version before the yank.
        ...(replacementLatest === null
          ? []
          : [
              client`INSERT INTO "npm_dist_tags" ${client.insert({
                packageName: data.packageName,
                tag: 'latest',
                version: replacementLatest,
                createdAt: now,
                updatedAt: now,
              })}`,
            ]),
        ...Sql.chunk(versions, Sql.rowsPerStatement(1, VERSION_STATUS_UPDATE_FIXED_PARAMETERS)).map(
          (slice) =>
            client`UPDATE "npm_package_versions" SET "status" = ${'yanked'}, "failed_at" = ${now}, "failure_reason" = ${data.reason}
WHERE (("npm_package_versions"."package_name" = ${data.packageName}) AND ("npm_package_versions"."version" IN ${Sql.list(slice)}))`,
        ),
        client`UPDATE "npm_packages" SET ${Sql.assignments({
          ...fields,
          ...change,
          updatedAt: now,
        })}
WHERE "npm_packages"."name" = ${data.packageName}`,
        ...Sql.chunk(versions, Sql.rowsPerStatement(1, 1)).map(
          (slice) =>
            client`DELETE FROM "npm_search_tokens"
WHERE (("npm_search_tokens"."package_name" = ${data.packageName}) AND ("npm_search_tokens"."version" IN ${Sql.list(slice)}))`,
        ),
        ...revokePackageOidcSessionsStatements(client, data.packageName, {
          now,
          requireNoActiveVersions: true,
        }),
      ]),
    )
    .pipe(Effect.catchTag('DatabaseError', removalFailure));

  return {
    eventId,
    yankedVersions: versions,
    r2Keys,
    quarantinedR2Keys: [],
    reason: data.reason,
  } satisfies PendingYank;
});

/**
 * Returns the version that `latest` moves to when a yank or purge removes the version it points at:
 * the newest remaining active version, or null when no version remains.
 */
export const findReplacementLatest = Effect.fnUntraced(function* (
  packageName: string,
  versions: Array<string>,
) {
  return newestVersion(
    (yield* loadTargetVersions(packageName, null, 'active'))
      .map((row) => row.version)
      .filter((version) => !versions.includes(version)),
  );
});

/**
 * Lists the R2 keys a yank moves into quarantine: the attachments and READMEs of the versions.
 */
const loadYankR2Keys = Effect.fnUntraced(function* (packageName: string, versions: Array<string>) {
  return [
    ...(yield* loadAttachments(packageName, versions)).map((row) => row.r2Key),
    ...(yield* loadReadmeKeys(packageName, versions)),
  ];
});

/**
 * Moves the objects of one recorded yank into quarantine and records the result on its audit row.
 * Returns how many objects could not be moved; the row stays `pending` while any remain, `complete`
 * otherwise.
 */
export const finishYankQuarantine = Effect.fnUntraced(function* (
  packageName: string,
  yank: PendingYank,
) {
  if (yank.r2Keys.length === 0 && yank.quarantinedR2Keys.length === 0) {
    return 0;
  }

  const outcome = yield* quarantineR2Keys(yank.eventId, yank.r2Keys);
  const quarantined = [...new Set([...yank.quarantinedR2Keys, ...outcome.quarantined])];
  const basePayload = {
    reason: yank.reason,
    yankedVersions: yank.yankedVersions,
    r2Keys: yank.r2Keys,
    quarantinedR2Keys: quarantined,
    quarantine: outcome.failed.length === 0 ? QUARANTINE_COMPLETE : QUARANTINE_PENDING,
  };
  const payload =
    outcome.failed.length === 0
      ? basePayload
      : { ...basePayload, quarantineFailed: outcome.failed };
  // Only a record that is still pending is updated: once a concurrent run
  // completed it, this run's view (possibly older) must not reopen it.
  const updated = yield* db('auditLogs.recordYankResult', (client) =>
    Sql.rows(
      { id: auditLogs.fields.id },
      client`UPDATE "audit_logs" SET "payload_json" = ${JSON.stringify(payload)}
WHERE (("audit_logs"."id" = ${yank.eventId}) AND ("audit_logs"."artifact_name" = ${packageName}) AND (json_extract("audit_logs"."payload_json", '$.quarantine') = ${QUARANTINE_PENDING}))
RETURNING "id"`,
    ),
  );
  // Nothing updated: another run already completed this quarantine.
  return updated.length === 0 ? 0 : outcome.failed.length;
});

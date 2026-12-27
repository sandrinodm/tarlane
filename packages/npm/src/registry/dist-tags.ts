import type { Ids } from '@tarlane/crypto';
import type { auditLogs, Insert } from '@tarlane/db';
import type { DatabaseClient, DatabaseError } from '@tarlane/db/d1';

import { distTags, packages, packageVersions } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Schema } from 'effect';

import { packageFieldsFromManifest } from './package-metadata.ts';
import { isRevisionConflict, nextMetadataRevision } from './revisions.ts';

/**
 * How many times to re-plan the mutation if another writer changed its inputs.
 */
const DIST_TAG_PLAN_RETRIES = 1;

/**
 * Dist-tag mutations can fail on a missing resource or a concurrent metadata change.
 */
export class NpmDistTagError extends Schema.TaggedError<NpmDistTagError>()('NpmDistTagError', {
  /**
   * The failure category for the calling surface to map to its error envelope.
   */
  reason: Schema.Literals(['package_not_found', 'version_not_found', 'tag_not_found', 'conflict']),
}) {}

/**
 * Dist-tag input after authorization, including the caller and audit fields.
 */
type DistTagMutation = {
  packageName: string;
  tag: string;
  now: number;
  eventId: string;
  actor: Pick<
    Insert<typeof auditLogs>,
    'actorType' | 'actorUserId' | 'actorTokenId' | 'actorLabel' | 'ipAddress' | 'userAgent'
  >;
} & ({ operation: 'set'; version: string } | { operation: 'remove'; requireExisting: boolean });

/**
 * Sets or removes a tag, updates the authoritative packument fields and its metadata revision, and
 * records the change-feed and audit events in one batch.
 */
export const mutateNpmDistTag = Effect.fn('mutateNpmDistTag')(function* (
  input: DistTagMutation,
): Effect.fn.Return<void, NpmDistTagError | DatabaseError, Database | Ids> {
  for (let attempt = 0; ; attempt += 1) {
    const plan = yield* readPlan(input);
    const revision = yield* nextMetadataRevision(plan.revision);
    const database = yield* Database;
    const applied = yield* database
      .query('npmDistTag.mutate', (db) =>
        Sql.batch(db, [
          snapshotGuard(db, input, plan),
          tagMutation(db, input),
          packageMutation(db, input, plan, revision),
          auditMutation(db, input, plan),
        ]),
      )
      .pipe(
        Effect.as(true),
        Effect.catchIf(isRevisionConflict, () => Effect.succeed(false)),
      );
    if (applied) {
      return undefined;
    }

    if (attempt >= DIST_TAG_PLAN_RETRIES) {
      return yield* new NpmDistTagError({ reason: 'conflict' });
    }
  }
});

/**
 * Loads the active latest target for the post-mutation package update.
 */
function activeLatestVersion(packageName: string) {
  return sql`(
    SELECT "npm_dist_tags"."version" FROM "npm_dist_tags"
    INNER JOIN "npm_package_versions"
      ON "npm_package_versions"."package_name" = "npm_dist_tags"."package_name"
      AND "npm_package_versions"."version" = "npm_dist_tags"."version"
      AND "npm_package_versions"."status" = 'active'
    WHERE "npm_dist_tags"."package_name" = ${packageName} AND "npm_dist_tags"."tag" = 'latest'
  )`;
}

/**
 * Loads the package revision and current target together in a single read.
 */
const readPlan = Effect.fnUntraced(function* (input: DistTagMutation) {
  const database = yield* Database;
  const { packageName, tag } = input;
  if (input.operation === 'set') {
    const row = yield* database.query('npmDistTag.readSet', (db) =>
      Sql.first(
        {
          revision: packages.fields.metadataRev,
          manifestJson: Schema.NullOr(packageVersions.fields.manifestJson),
        },
        db`SELECT "npm_packages"."metadata_rev" AS "revision", "npm_package_versions"."manifest_json" AS "manifestJson"
FROM "npm_packages"
LEFT JOIN "npm_package_versions" ON (("npm_package_versions"."package_name" = "npm_packages"."name") AND ("npm_package_versions"."version" = ${input.version}) AND ("npm_package_versions"."status" = ${'active'}))
WHERE "npm_packages"."name" = ${packageName}`,
      ),
    );
    if (row === undefined) {
      return yield* new NpmDistTagError({ reason: 'package_not_found' });
    }

    if (row.manifestJson === null) {
      return yield* new NpmDistTagError({ reason: 'version_not_found' });
    }

    return { revision: row.revision, version: input.version, manifestJson: row.manifestJson };
  }

  const row = yield* database.query('npmDistTag.readRemove', (db) =>
    Sql.first(
      {
        revision: packages.fields.metadataRev,
        version: Schema.NullOr(distTags.fields.version),
      },
      db`SELECT "npm_packages"."metadata_rev" AS "revision", "npm_dist_tags"."version"
FROM "npm_packages"
LEFT JOIN "npm_dist_tags" ON (("npm_dist_tags"."package_name" = "npm_packages"."name") AND ("npm_dist_tags"."tag" = ${tag}))
WHERE "npm_packages"."name" = ${packageName}`,
    ),
  );
  if (row === undefined) {
    return yield* new NpmDistTagError({ reason: 'package_not_found' });
  }

  if (row.version === null && input.requireExisting) {
    return yield* new NpmDistTagError({ reason: 'tag_not_found' });
  }

  return { ...row, manifestJson: null };
});

/**
 * The revision and target snapshot the write batch checks.
 */
type DistTagPlan = Effect.Success<ReturnType<typeof readPlan>>;

/**
 * Rejects stale revisions, disappeared versions, and concurrently replaced tags.
 */
function snapshotGuard(db: DatabaseClient, input: DistTagMutation, plan: DistTagPlan) {
  const { packageName, tag } = input;
  const currentTarget =
    input.operation === 'set'
      ? sql`EXISTS (
        SELECT 1 FROM "npm_package_versions"
        WHERE "npm_package_versions"."package_name" = ${packageName}
          AND "npm_package_versions"."version" = ${input.version}
          AND "npm_package_versions"."status" = 'active'
          AND "npm_package_versions"."manifest_json" = ${plan.manifestJson}
      )`
      : sql`(SELECT "npm_dist_tags"."version" FROM "npm_dist_tags"
        WHERE "npm_dist_tags"."package_name" = ${packageName} AND "npm_dist_tags"."tag" = ${tag}
      ) IS ${plan.version}`;
  return db`INSERT INTO "npm_batch_guards" ("reason")
${sql`
    SELECT 'dist_tag_snapshot' WHERE NOT EXISTS (
      SELECT 1 FROM "npm_packages"
      WHERE "npm_packages"."name" = ${packageName}
        AND "npm_packages"."metadata_rev" = ${plan.revision}
        AND ${currentTarget}
    )
  `}`;
}

/**
 * Applies the tag row change after the snapshot guard succeeds.
 */
function tagMutation(db: DatabaseClient, input: DistTagMutation) {
  const { packageName, tag, now } = input;
  if (input.operation === 'remove') {
    return db`DELETE FROM "npm_dist_tags"
WHERE (("npm_dist_tags"."package_name" = ${packageName}) AND ("npm_dist_tags"."tag" = ${tag}))`;
  }

  return db`INSERT INTO "npm_dist_tags" ${db.insert({ packageName, tag, version: input.version, createdAt: now, updatedAt: now })}
ON CONFLICT ("package_name", "tag") DO UPDATE SET ${Sql.assignments({ version: input.version, updatedAt: now })}`;
}

/**
 * Records one metadata change and keeps the package summary aligned with latest.
 */
function packageMutation(
  db: DatabaseClient,
  input: DistTagMutation,
  plan: DistTagPlan,
  revision: string,
) {
  const { packageName, tag, now } = input;
  const latestFields = tag === 'latest' ? packageFieldsFromManifest(plan.manifestJson) : {};
  const change = input.operation === 'set' ? { version: input.version } : {};
  return db`UPDATE "npm_packages" SET ${Sql.assignments({
    ...latestFields,
    latestVersion: activeLatestVersion(packageName),
    metadataRev: revision,
    changeEvent: input.operation === 'set' ? 'package:dist-tag' : 'package:dist-tag-rm',
    changeJson: JSON.stringify({ 'dist-tag': tag, ...change }),
    changeEventRev: revision,
    updatedAt: now,
  })}
WHERE "npm_packages"."name" = ${packageName}`;
}

/**
 * Attributes the tag change to the caller who authorized it.
 */
function auditMutation(db: DatabaseClient, input: DistTagMutation, plan: DistTagPlan) {
  const { eventId, packageName, tag, now } = input;
  return db`INSERT INTO "audit_logs" ${db.insert({
    ...input.actor,
    id: eventId,
    eventType:
      input.operation === 'set' ? 'npm.package.dist_tag.set' : 'npm.package.dist_tag.delete',
    targetType: 'artifact',
    targetId: packageName,
    artifactKind: 'npm_package',
    artifactName: packageName,
    artifactReference: plan.version,
    payloadJson: JSON.stringify({ tag }),
    createdAt: now,
  })}`;
}

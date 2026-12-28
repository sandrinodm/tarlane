import type { NpmDistTagError } from '@tarlane/npm/registry';

import { requireAdminRole } from '@/server/auth/roles.server.ts';
import { prefixedId } from '@/server/ids.server.ts';
import { decodeInput } from '@/server/runtime/bridge.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { WebError } from '@/server/runtime/errors.server.ts';
import { AuditLogs, buildAuditStatement } from '@/server/services/audit-logs.service.ts';
import { PublishGrants } from '@/server/services/publish-grants.service.ts';
import { nowSeconds } from '@/server/utils.server.ts';
import { packages, packageVersions } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { mutateNpmDistTag, revisionForVisibility, revisionGuard } from '@tarlane/npm/registry';
import { Effect, Schema } from 'effect';

import type { PendingYank } from './quarantine.server.ts';

import { notFound, packageNotFound, removalFailure } from './errors.server.ts';
import {
  DeleteDistTagSchema,
  DeprecateSchema,
  FinishYankSchema,
  SetDistTagSchema,
  VisibilitySchema,
  YankSchema,
} from './inputs.server.ts';
import { reindexPackage, changeEventColumns, withDeprecated } from './metadata.server.ts';
import { purgePackageHandler } from './purge.server.ts';
import { loadPendingYanks } from './quarantine.server.ts';
import { loadPackageForMutation, loadTargetVersions } from './queries.server.ts';
import { commitYank, finishYankQuarantine } from './yank.server.ts';

export { purgePackageHandler };

/**
 * Decoder for stored JSON manifests; malformed stored JSON fails as a defect.
 */
const decodeStoredManifestJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

/**
 * Failure for a version that is missing or not active.
 */
const activeVersionNotFound = () => notFound('Active version not found');

/**
 * Updates package visibility from the dashboard.
 *
 * Maintainers and owners can make a package private; making it public is administrator-only. Input,
 * signed-in user, then the role check, before the package is touched.
 */
export const setPackageVisibilityHandler = Effect.fn('npmPackages.setPackageVisibilityHandler')(
  function* (input: unknown) {
    const data = yield* decodeInput(VisibilitySchema)(input);
    const user = yield* (yield* CurrentUser).required;
    if (data.visibility === 'public') {
      yield* requireAdminRole(user);
    } else {
      yield* (yield* PublishGrants).assertPackageRole(user, data.packageName, 'maintainer');
    }

    const now = yield* nowSeconds;
    const updated = yield* db('packages.setVisibility', (client) =>
      Sql.rows(
        { name: packages.fields.name },
        client`UPDATE "npm_packages" SET "visibility" = ${data.visibility}, "metadata_rev" = ${revisionForVisibility(data.visibility)}, "updated_at" = ${now}
WHERE "npm_packages"."name" = ${data.packageName}
RETURNING "name"`,
      ),
    );
    if (updated.length === 0) {
      return yield* packageNotFound();
    }

    yield* (yield* AuditLogs).write({
      eventType: 'npm.package.visibility.changed',
      actor: { userId: user.id, label: user.email },
      targetType: 'artifact',
      targetId: data.packageName,
      artifactKind: 'npm_package',
      artifactName: data.packageName,
      payload: { visibility: data.visibility },
    });

    return { ok: true };
  },
);

/**
 * Creates or updates an npm dist-tag from the dashboard.
 */
export const setDistTagHandler = Effect.fn('npmPackages.setDistTagHandler')(function* (
  input: unknown,
) {
  const data = yield* decodeInput(SetDistTagSchema)(input);
  const user = yield* (yield* CurrentUser).required;
  yield* (yield* PublishGrants).assertPackageRole(user, data.packageName, 'maintainer');
  yield* mutateNpmDistTag({
    operation: 'set',
    ...data,
    actor: { actorType: 'user', actorUserId: user.id, actorLabel: user.email },
    now: yield* nowSeconds,
    eventId: yield* prefixedId('evt'),
  }).pipe(Effect.catchTags({ NpmDistTagError: distTagFailure, DatabaseError: Effect.die }));
  yield* reindexPackage(data.packageName);

  return { ok: true };
});

/**
 * Deletes an npm dist-tag from the dashboard.
 */
export const deleteDistTagHandler = Effect.fn('npmPackages.deleteDistTagHandler')(function* (
  input: unknown,
) {
  const data = yield* decodeInput(DeleteDistTagSchema)(input);
  const user = yield* (yield* CurrentUser).required;
  yield* (yield* PublishGrants).assertPackageRole(user, data.packageName, 'maintainer');
  if (data.tag === 'latest') {
    return yield* new WebError({
      reason: 'invalid_input',
      message: 'The latest dist-tag cannot be removed.',
    });
  }

  yield* mutateNpmDistTag({
    operation: 'remove',
    ...data,
    requireExisting: false,
    actor: { actorType: 'user', actorUserId: user.id, actorLabel: user.email },
    now: yield* nowSeconds,
    eventId: yield* prefixedId('evt'),
  }).pipe(Effect.catchTags({ NpmDistTagError: distTagFailure, DatabaseError: Effect.die }));
  yield* reindexPackage(data.packageName);

  return { ok: true };
});

/**
 * Maps each shared dist-tag error reason to its dashboard-facing error factory.
 */
const DIST_TAG_FAILURES: Record<NpmDistTagError['reason'], () => WebError> = {
  /**
   * Package row does not exist.
   */
  package_not_found: packageNotFound,

  /**
   * Target version does not exist or is not active.
   */
  version_not_found: activeVersionNotFound,

  /**
   * Named dist-tag does not exist.
   */
  tag_not_found: () => notFound('Dist-tag not found'),

  /**
   * Concurrent package metadata update conflicted.
   */
  conflict: () =>
    new WebError({ reason: 'conflict', message: 'Package metadata changed. Try again.' }),
};

/**
 * Renders a shared dist-tag failure for the dashboard.
 */
function distTagFailure(error: NpmDistTagError): Effect.Effect<never, WebError> {
  return Effect.fail(DIST_TAG_FAILURES[error.reason]());
}

/**
 * Sets or clears package version deprecation metadata from the dashboard.
 */
export const deprecatePackageVersionHandler = Effect.fn(
  'npmPackages.deprecatePackageVersionHandler',
)(function* (input: unknown) {
  const data = yield* decodeInput(DeprecateSchema)(input);
  const user = yield* (yield* CurrentUser).required;
  yield* (yield* PublishGrants).assertPackageRole(user, data.packageName, 'maintainer');
  const packageRow = yield* loadPackageForMutation(data.packageName);
  if (packageRow === undefined) {
    return yield* packageNotFound();
  }

  const versionRow = yield* db('packageVersions.findActiveManifest', (client) =>
    Sql.first(
      {
        version: packageVersions.fields.version,
        manifestJson: packageVersions.fields.manifestJson,
        abbreviatedManifestJson: packageVersions.fields.abbreviatedManifestJson,
      },
      client`SELECT "npm_package_versions"."version", "npm_package_versions"."manifest_json" AS "manifestJson", "npm_package_versions"."abbreviated_manifest_json" AS "abbreviatedManifestJson"
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${data.packageName}) AND ("npm_package_versions"."version" = ${data.version}) AND ("npm_package_versions"."status" = ${'active'})) LIMIT ${1}`,
    ),
  );
  if (versionRow === undefined) {
    return yield* activeVersionNotFound();
  }

  const now = yield* nowSeconds;
  // A stored manifest that is not JSON is a defect, as it was when the parse threw.
  const manifest = withDeprecated(decodeStoredManifestJson(versionRow.manifestJson), data.message);
  const abbreviatedManifest = withDeprecated(
    decodeStoredManifestJson(versionRow.abbreviatedManifestJson),
    data.message,
  );
  const change = yield* changeEventColumns(
    packageRow.metadataRev,
    data.message === null ? 'package:undeprecated' : 'package:deprecated',
    { deprecated: data.version },
  );
  const eventId = yield* prefixedId('evt');
  // The guard refuses the batch when a yank, purge or other change moved the package revision after
  // the manifest was read.
  yield* (yield* Database)
    .query('npmPackages.deprecateBatch', (client) =>
      Sql.batch(client, [
        revisionGuard(client, data.packageName, packageRow.metadataRev),
        client`UPDATE "npm_package_versions" SET "deprecated" = ${data.message}, "manifest_json" = ${JSON.stringify(manifest)}, "abbreviated_manifest_json" = ${JSON.stringify(abbreviatedManifest)}
WHERE (("npm_package_versions"."package_name" = ${data.packageName}) AND ("npm_package_versions"."version" = ${data.version}))`,
        client`UPDATE "npm_packages" SET ${Sql.assignments({ ...change, updatedAt: now })}
WHERE "npm_packages"."name" = ${data.packageName}`,
        buildAuditStatement(client, {
          id: eventId,
          eventType: 'npm.package.deprecate',
          actor: { userId: user.id, label: user.email },
          targetType: 'artifact',
          targetId: data.packageName,
          artifactKind: 'npm_package',
          artifactName: data.packageName,
          artifactReference: data.version,
          payload: { version: data.version, message: data.message },
          now,
        }),
      ]),
    )
    .pipe(Effect.catchTag('DatabaseError', removalFailure));

  return { ok: true };
});

/**
 * Yanks one package version or all active versions from the dashboard.
 *
 * The metadata change (dist-tags, version status, package revision, search tokens) and an audit row
 * that records the quarantine still to do are one D1 batch. The R2 objects are then moved into
 * quarantine, each move idempotent. A move that fails is logged and recorded on the audit row, and
 * the request fails with a message that points at the "Finish yank" action of the version row. That
 * action (or yanking the same version again, or all versions) finds the unfinished record and
 * completes the remaining moves instead of reporting that no active version exists.
 */
export const yankPackageVersionHandler = Effect.fn('npmPackages.yankPackageVersionHandler')(
  function* (input: unknown) {
    const data = yield* decodeInput(YankSchema)(input);
    const user = yield* (yield* CurrentUser).required;
    yield* (yield* PublishGrants).assertPackageRole(user, data.packageName, 'maintainer');
    const packageRow = yield* loadPackageForMutation(data.packageName);
    if (packageRow === undefined) {
      return yield* packageNotFound();
    }

    const targetVersions = yield* loadTargetVersions(data.packageName, data.version, 'active');
    const unfinished = yield* loadPendingYanks(data.packageName, data.version);
    if (targetVersions.length === 0 && unfinished.length === 0) {
      return yield* activeVersionNotFound();
    }

    const yanks: Array<PendingYank> = [...unfinished];
    if (targetVersions.length > 0) {
      yanks.push(
        yield* commitYank(
          data,
          user,
          packageRow,
          targetVersions.map((row) => row.version),
        ),
      );
    }

    return yield* completeYanks(data.packageName, yanks);
  },
);

/**
 * Finishes the recorded yanks of a version whose quarantine did not complete.
 *
 * It only moves the objects listed in those records and never commits a new yank, so a version
 * published again under the same number after a purge stays available.
 */
export const finishPackageYankHandler = Effect.fn('npmPackages.finishPackageYankHandler')(
  function* (input: unknown) {
    const data = yield* decodeInput(FinishYankSchema)(input);
    const user = yield* (yield* CurrentUser).required;
    yield* (yield* PublishGrants).assertPackageRole(user, data.packageName, 'maintainer');
    if ((yield* loadPackageForMutation(data.packageName)) === undefined) {
      return yield* packageNotFound();
    }

    const unfinished = yield* loadPendingYanks(data.packageName, data.version);
    if (unfinished.length === 0) {
      return yield* notFound('No unfinished yank was found for this version.');
    }

    return yield* completeYanks(data.packageName, unfinished);
  },
);

/**
 * Moves the objects of committed yanks into quarantine and fails when any could not be moved.
 */
const completeYanks = Effect.fnUntraced(function* (
  packageName: string,
  yanks: ReadonlyArray<PendingYank>,
) {
  // The search index is rebuilt from the committed state. That also repairs a run that
  // stopped after the batch.
  yield* reindexPackage(packageName);
  let failedCount = 0;
  for (const yank of yanks) {
    failedCount += yield* finishYankQuarantine(packageName, yank);
  }

  if (failedCount > 0) {
    return yield* new WebError({
      reason: 'failed',
      message:
        `The yank was saved, but ${failedCount} stored ${failedCount === 1 ? 'file' : 'files'} ` +
        'could not be moved to quarantine. Use Finish yank on the version to try again.',
    });
  }

  return { ok: true };
});

import { generatePrefixedId, packageVersions } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { isRevisionConflict, nextMetadataRevision } from '@tarlane/npm/registry';
import { ObjectStorage } from '@tarlane/storage';
import { Cause, Effect } from 'effect';

import type { PublishOrganization } from '../organizations.ts';
import type { UploadedPublishArtifacts } from './activate-batch.ts';
import type { ActivatePublishInput, ActivatedPublish, ValidatedPublish } from './types.ts';

import { unixSeconds } from '../../runtime/time.ts';
import {
  ensurePublishOrganizationStillActive,
  resolvePublishOrganization,
} from '../organizations.ts';
import { Search } from '../search/index.ts';
import { SigningKeys } from '../signing.ts';
import { activationRolledBack, readPackageActivationRow, withPublisher } from './activate-audit.ts';
import { buildActivationBatch } from './activate-batch.ts';
import {
  assertMayRestrict,
  assertNewPackageAllowed,
  explainTrippedGuard,
} from './activate-guards.ts';
import {
  activationFailure,
  failActivation,
  markPublishAttemptFailed,
  writePublishFailureAuditLog,
} from './failures.ts';
import {
  finalAttachmentKey,
  finalReadmeKey,
  finalTarballKey,
  readmeContentType,
  readmeFilename,
  stageAttachmentKey,
  stageTarballKey,
} from './keys.ts';
import { putPublishTarball } from './tarball-storage.ts';
import { PublishActivationError } from './types.ts';

/**
 * Staging and final R2 key paths for one provenance attachment.
 */
type ProvenanceKeyPlan = {
  /**
   * Validated provenance attachment payload.
   */
  attachment: ValidatedPublish['provenanceAttachments'][number];

  /**
   * Staging R2 key written prior to activation.
   */
  stagedKey: string;

  /**
   * Final R2 key referenced by the activated attachment row.
   */
  finalKey: string;
};

/**
 * Mutable progress flags tracked so failure cleanup knows whether an attempt row exists or the
 * atomic D1 batch was already transmitted.
 */
type ActivationProgress = {
  /**
   * Whether the `publish_attempts` row was inserted.
   */
  attemptCreated: boolean;

  /**
   * Whether the final atomic `client.batch(...)` call was sent to D1.
   */
  activationSent: boolean;
};

/**
 * Fails when the version already exists, when the name is not allowed for a new package, or when
 * the token may not create a public package. Only reads.
 */
const requireActivatable = Effect.fnUntraced(function* (input: ActivatePublishInput) {
  const database = yield* Database;
  const existingVersion = yield* database
    .query('versions.exists', (db) =>
      Sql.first(
        { version: packageVersions.fields.version },
        db`SELECT "npm_package_versions"."version"
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${input.publish.packageName}) AND ("npm_package_versions"."version" = ${input.publish.version})) LIMIT ${1}`,
      ),
    )
    .pipe(
      Effect.catch((error) =>
        failActivation(activationFailure(error, undefined), Cause.fail(error)),
      ),
    );
  if (existingVersion !== undefined) {
    return yield* new PublishActivationError({
      status: 409,
      error: 'conflict',
      reason: 'package version already exists',
      code: 'E_VERSION_EXISTS',
    });
  }

  const existingPackage = yield* readPackageActivationRow(input.publish.packageName).pipe(
    Effect.catch((error) => failActivation(activationFailure(error, undefined), Cause.fail(error))),
  );
  const isNewPackage = existingPackage === null || !existingPackage.hasVersions;
  yield* assertNewPackageAllowed(input, isNewPackage);
  yield* assertMayRestrict(input, existingPackage).pipe(
    Effect.mapError((error) => activationFailure(error, undefined)),
  );
  return undefined;
});

/**
 * Signs the version for `dist.signatures`; null when no signing key is configured.
 */
const signNewVersion = Effect.fnUntraced(function* (publish: ValidatedPublish) {
  const signing = yield* SigningKeys;
  const signingKey = yield* signing.current;
  if (signingKey === null) {
    return null;
  }

  yield* signing.retain(signingKey);
  return yield* signing.sign(
    signingKey,
    publish.packageName,
    publish.version,
    publish.tarball.sha512Integrity,
  );
});

/**
 * Uploads staged and final R2 objects for a publish attempt and updates the attempt row to
 * `r2_uploaded`.
 */
const uploadPublishArtifacts = Effect.fnUntraced(function* (options: {
  input: ActivatePublishInput;
  attemptId: string;
  stagedKey: string;
  finalKey: string;
  provenanceKeys: Array<ProvenanceKeyPlan>;
  progress: ActivationProgress;
}) {
  const { input, attemptId, stagedKey, finalKey, provenanceKeys, progress } = options;
  const database = yield* Database;
  const storage = yield* ObjectStorage;
  yield* database.query(
    'publishAttempts.start',
    (db) =>
      db`INSERT INTO "npm_publish_attempts" ${db.insert({
        id: attemptId,
        packageName: input.publish.packageName,
        version: input.publish.version,
        tokenId: input.tokenId,
        status: 'started',
        r2Key: stagedKey,
      })}`,
  );
  progress.attemptCreated = true;

  yield* putPublishTarball(stagedKey, input.publish.tarball);
  for (const provenance of provenanceKeys) {
    yield* storage.put(provenance.stagedKey, provenance.attachment.bytes, {
      httpMetadata: { contentType: provenance.attachment.contentType },
    });
  }

  yield* database.query(
    'publishAttempts.uploaded',
    (db) =>
      db`UPDATE "npm_publish_attempts" SET "status" = ${'r2_uploaded'}, "r2_key" = ${stagedKey}
WHERE "npm_publish_attempts"."id" = ${attemptId} AND "status" = 'started'`,
  );

  const finalObject = yield* putPublishTarball(finalKey, input.publish.tarball);
  const finalProvenanceObjects: UploadedPublishArtifacts['finalProvenanceObjects'] = [];
  for (const provenance of provenanceKeys) {
    const object = yield* storage.put(provenance.finalKey, provenance.attachment.bytes, {
      httpMetadata: { contentType: provenance.attachment.contentType },
    });
    finalProvenanceObjects.push({
      attachmentName: provenance.attachment.attachmentName,
      finalKey: provenance.finalKey,
      object,
    });
  }

  const readmeText = input.publish.packageMetadata.readme;
  const readmeName = readmeFilename(input.publish.packageMetadata.readmeFilename);
  const readmeBytes = readmeText === null ? null : new TextEncoder().encode(readmeText);
  const readmeKey = readmeBytes === null ? null : finalReadmeKey(input.publish, attemptId);
  if (readmeBytes !== null && readmeKey !== null) {
    yield* storage.put(readmeKey, readmeBytes, {
      httpMetadata: { contentType: readmeContentType(readmeName) },
    });
  }

  return {
    finalObject,
    finalProvenanceObjects,
    readmeKey,
    readmeName,
    readmeLength: readmeBytes?.byteLength ?? null,
  } satisfies UploadedPublishArtifacts;
});

/**
 * Uploads artifacts, verifies organization state, and executes the atomic D1 activation batch.
 */
const runActivationTransaction = Effect.fnUntraced(function* (options: {
  input: ActivatePublishInput;
  attemptId: string;
  stagedKey: string;
  finalKey: string;
  provenanceKeys: Array<ProvenanceKeyPlan>;
  publishOrganization: PublishOrganization | null;
  signature: { sig: string; keyid: string } | null;
  progress: ActivationProgress;
}) {
  const { input, attemptId, finalKey, provenanceKeys, publishOrganization, signature, progress } =
    options;
  const database = yield* Database;
  const artifacts = yield* uploadPublishArtifacts(options);
  // Rebuild only the metadata batch on a confirmed rollback. R2 uploads and
  // signing happen once, even when two first publishes read an absent package.
  let startedPrivate = false;
  const activate = Effect.gen(function* () {
    if (publishOrganization !== null) {
      yield* ensurePublishOrganizationStillActive(publishOrganization);
    }

    const now = yield* unixSeconds;
    const packageActivation = yield* readPackageActivationRow(input.publish.packageName);
    const isNewPackage = packageActivation === null || !packageActivation.hasVersions;
    yield* assertNewPackageAllowed(input, isNewPackage, attemptId);
    yield* assertMayRestrict(input, packageActivation);
    // Preserve the initial visibility decision when a racing public publish wins. A visibility
    // already chosen for a versionless package is not decided by its first version.
    startedPrivate ||=
      isNewPackage &&
      (packageActivation === null || packageActivation.visibilityPending) &&
      input.publish.visibility === 'private';
    const nextRev = yield* nextMetadataRevision(packageActivation?.metadataRev ?? null);
    const activationStatements = buildActivationBatch({
      client: database.client,
      input,
      attemptId,
      finalKey,
      provenanceFinalKeys: provenanceKeys.map((provenance) => provenance.finalKey),
      artifacts,
      publishOrganization,
      packageActivation,
      startedPrivate,
      metadataRev: nextRev,
      signature,
      now,
    });

    progress.activationSent = true;
    yield* database
      .query('publish.activate', (client) => Sql.batch(client, activationStatements))
      .pipe(
        Effect.catch((error) => {
          if (!isRevisionConflict(error.cause)) {
            return Effect.fail(error);
          }

          progress.activationSent = false;
          return explainTrippedGuard({ input, attemptId, publishOrganization, now });
        }),
      );
    return nextRev;
  });
  return yield* activate.pipe(
    Effect.retry({
      times: 3,
      while: (error) =>
        error._tag === 'PublishActivationError' && error.code === 'E_REVISION_CONFLICT',
    }),
  );
});

/**
 * Cleans up unreferenced objects and records failure state when activation fails or rolls back.
 */
const handleActivationCause = Effect.fnUntraced(function* (options: {
  cause: Cause.Cause<unknown>;
  input: ActivatePublishInput;
  attemptId: string;
  stagedKeys: Array<string>;
  finalKey: string;
  provenanceKeys: Array<ProvenanceKeyPlan>;
  progress: ActivationProgress;
}) {
  const { cause, input, attemptId, stagedKeys, finalKey, provenanceKeys, progress } = options;
  // An interrupted request did not fail the publish; let the interruption
  // propagate instead of recording a failed attempt.
  if (Cause.hasInterruptsOnly(cause)) {
    return yield* Effect.failCause(
      Cause.fromReasons<never>(cause.reasons.filter(Cause.isInterruptReason)),
    );
  }

  const storage = yield* ObjectStorage;
  const failure = activationFailure(Cause.squash(cause), attemptId);
  if (progress.activationSent && !activationRolledBack(cause)) {
    // The batch may have committed without its result reaching us, so the version may be live
    // and its objects referenced. Only the staging copies are certainly unused. Keep the rest
    // and the attempt row: an attempt that did not activate stays `r2_uploaded`, and the
    // abandoned-publish sweep reclaims its objects; an activated attempt is never swept.
    yield* storage.deleteQuietly(stagedKeys);
    return yield* failActivation(failure, cause);
  }

  yield* storage.deleteQuietly([
    ...stagedKeys,
    finalKey,
    ...provenanceKeys.map((provenance) => provenance.finalKey),
    finalReadmeKey(input.publish, attemptId),
  ]);
  if (progress.attemptCreated) {
    yield* markPublishAttemptFailed(attemptId, failure);
  }

  yield* writePublishFailureAuditLog(input, attemptId, failure);
  return yield* failActivation(failure, cause);
});

/**
 * Activates a validated npm publish document in R2 and D1.
 *
 * R2 writes cannot participate in a D1 transaction, so this function uses a staged object, Effect
 * SQL metadata writes, best-effort cleanup, and an explicit publish attempt row to make partial
 * failures observable and recoverable.
 */
export const activatePublish = Effect.fn('activatePublish')(function* (
  publishInput: ActivatePublishInput,
) {
  const input = {
    ...publishInput,
    publish: withPublisher(publishInput.publish, publishInput.actor ?? null),
  };
  const storage = yield* ObjectStorage;
  yield* requireActivatable(input);
  const publishOrganization = yield* resolvePublishOrganization({
    packageName: input.publish.packageName,
    scope: input.publish.scope,
  }).pipe(
    Effect.catch((error) => {
      const failure = activationFailure(error, undefined);
      return writePublishFailureAuditLog(input, null, failure).pipe(
        Effect.andThen(failActivation(failure, Cause.fail(error))),
      );
    }),
  );
  const signature = yield* signNewVersion(input.publish);

  const attemptId = generatePrefixedId('pub');
  const stagedKey = stageTarballKey(input.publish, attemptId);
  const finalKey = finalTarballKey(input.publish, attemptId);
  const provenanceKeys: Array<ProvenanceKeyPlan> = input.publish.provenanceAttachments.map(
    (attachment) => ({
      attachment,
      stagedKey: stageAttachmentKey(input.publish, attachment.attachmentName, attemptId),
      finalKey: finalAttachmentKey(input.publish, attachment.attachmentName, attemptId),
    }),
  );
  const stagedKeys = [stagedKey, ...provenanceKeys.map((provenance) => provenance.stagedKey)];
  const progress: ActivationProgress = { attemptCreated: false, activationSent: false };
  const metadataRev = yield* runActivationTransaction({
    input,
    attemptId,
    stagedKey,
    finalKey,
    provenanceKeys,
    publishOrganization,
    signature,
    progress,
  }).pipe(
    // R2 writes cannot join the D1 batch, so a failure before the batch, or one that rolled it
    // back, removes unreferenced objects and records the failed attempt.
    Effect.catchCause((cause) =>
      handleActivationCause({
        cause,
        input,
        attemptId,
        stagedKeys,
        finalKey,
        provenanceKeys,
        progress,
      }),
    ),
  );

  yield* storage.deleteQuietly(stagedKeys);
  const search = yield* Search;
  yield* search.reindex(input.publish.packageName).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning('failed to reindex activated package version', cause).pipe(
        Effect.annotateLogs({
          event: 'npm.package.search_index.failed',
          packageName: input.publish.packageName,
          version: input.publish.version,
        }),
      ),
    ),
  );

  return {
    metadataRev,
    tarballKey: finalKey,
    attemptId,
  } satisfies ActivatedPublish;
});

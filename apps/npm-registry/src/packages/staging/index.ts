import { Ids } from '@tarlane/crypto';
import { packages, packageVersions } from '@tarlane/db';
import { Database, isUniqueConstraintViolation } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { newPackageNameProblem } from '@tarlane/npm';
import { isRevisionConflict, nextMetadataRevision } from '@tarlane/npm/registry';
import { ObjectStorage } from '@tarlane/storage';
import { Cause, Effect, Exit, Schema } from 'effect';

import type { AuthToken } from '../../auth/tokens.ts';
import type { ManagementActor } from '../management/index.ts';
import type { ValidatedPublish } from '../publish/index.ts';

import { isAdminToken, loadTokenById, publishPolicyAllows } from '../../auth/tokens.ts';
import { RegistryConfig } from '../../runtime/config.ts';
import { RegistryError } from '../../runtime/errors.ts';
import { unixSeconds } from '../../runtime/time.ts';
import {
  ensurePublishOrganizationStillActive,
  resolvePublishOrganization,
} from '../organizations.ts';
import {
  activatePublish,
  PUBLIC_PACKAGE_ADMIN_ONLY,
  validatePublishDocument,
} from '../publish/index.ts';
import { parsePublishDocumentStream } from '../publish/read-document.ts';
import {
  asByteStream,
  putPublishTarball,
  readStoredPublishTarball,
} from '../publish/tarball-storage.ts';
import {
  auditRow,
  encodeStagedJson,
  expireStagedVersion,
  isOtherAdmin,
  isRegistryError,
  provesNothingStaged,
  requireHumanReviewer,
  requireStagedVersion,
  stageGuards,
  STAGED_VERSION_TTL_SECONDS,
  stagedDocumentUnreadable,
  versionExists,
  withStagedTarballData,
} from './helpers.ts';

export { deleteUnusedPlaceholder, STAGED_VERSION_TTL_SECONDS } from './helpers.ts';
export {
  deleteStagedVersion,
  getStagedTarball,
  getStagedVersion,
  getVersionStatus,
  listStagedVersions,
} from './read.ts';

/**
 * R2 metadata set only by this registry on a staged document with external tarball bytes.
 */
const STAGED_DOCUMENT_FORMAT = 'npm-publish-document-v2';

/**
 * Checks version uniqueness, package visibility rules, name rules, and organization ownership
 * before staging writes any R2 object or D1 row.
 */
const validateStagePreconditions = Effect.fnUntraced(function* (
  publish: ValidatedPublish,
  token: AuthToken,
) {
  const database = yield* Database;
  const existing = yield* database.query('staging.existingVersion', (db) =>
    Sql.first(
      { status: packageVersions.fields.status },
      db`SELECT "npm_package_versions"."status"
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${publish.packageName}) AND ("npm_package_versions"."version" = ${publish.version})) LIMIT ${1}`,
    ),
  );
  if (existing !== undefined) {
    return yield* versionExists();
  }

  const packageRow = yield* database.query('staging.existingPackage', (db) =>
    Sql.first(
      {
        name: packages.fields.name,
        visibility: packages.fields.visibility,
        visibilityPending: packages.fields.visibilityPending,
        hasVersions: Schema.Number,
      },
      db`SELECT "npm_packages"."name",
  "npm_packages"."visibility",
  "npm_packages"."visibility_pending" AS "visibilityPending",
  EXISTS (
    SELECT 1 FROM "npm_package_versions"
    WHERE "npm_package_versions"."package_name" = "npm_packages"."name"
  ) AS "hasVersions"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${publish.packageName} LIMIT ${1}`,
    ),
  );
  const isNewPackage = packageRow === undefined || packageRow.hasVersions !== 1;
  if (isNewPackage && publish.visibility === 'public' && !isAdminToken(token)) {
    return yield* RegistryError.forbidden(PUBLIC_PACKAGE_ADMIN_ONLY);
  }

  const nameProblem = isNewPackage ? newPackageNameProblem(publish.packageName) : null;
  if (nameProblem !== null) {
    return yield* RegistryError.create(400, 'publish_invalid', nameProblem, 'E_PUBLISH_INVALID');
  }

  // Fails at staging time, not at approval, when a scoped package has no active
  // organization; the id also links the reserved package row below.
  const organization = yield* resolvePublishOrganization({
    packageName: publish.packageName,
    scope: publish.scope,
  });
  // Approval keeps the visibility of an existing package, or one already chosen for a reserved
  // name, unless the document asks for restricted access, as a direct publish does.
  const access =
    packageRow === undefined ||
    packageRow.visibilityPending === 1 ||
    publish.publishAccess === 'restricted'
      ? publish.visibility
      : packageRow.visibility;
  return { access, organization };
});

/**
 * Stages a publish document for maintainer approval.
 *
 * The document goes through the same validation as a direct publish, so anything that could not be
 * published is rejected at staging time rather than at approval. The document and tarball are kept
 * in R2 under `_staged/{id}/`. Staging the first version of a package reserves the package name.
 */
export const stageVersion = Effect.fn('stageVersion')(function* (
  packageName: string,
  document: unknown,
  token: AuthToken,
  actor: ManagementActor,
) {
  const config = yield* RegistryConfig;
  const publish = yield* validatePublishDocument({
    routePackageName: packageName,
    document,
    maxPublishBytes: config.maxPublishBytes,
    maxReadmeBytes: config.maxReadmeBytes,
  });
  const { access, organization } = yield* validateStagePreconditions(publish, token);
  // npm validates stage ids as UUIDs before calling the registry.
  const ids = yield* Ids;
  const id = yield* ids.uuid;
  const documentR2Key = `_staged/${id}/document.json`;
  const tarballR2Key = `_staged/${id}/${publish.tarball.attachmentName}`;
  const database = yield* Database;
  const storage = yield* ObjectStorage;
  const now = yield* unixSeconds;
  const metadataRev = yield* nextMetadataRevision(null);

  // Only a failure that proves no row was written permits eager cleanup (see
  // `provesNothingStaged`). Anything else may hide a committed insert; the orphan sweep checks
  // row ownership before deleting objects.
  const [, expired] = yield* Effect.gen(function* () {
    const strippedDocument = withStagedTarballData(document, null) ?? document;
    yield* storage.put(documentR2Key, encodeStagedJson(strippedDocument), {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: { format: STAGED_DOCUMENT_FORMAT },
    });
    yield* putPublishTarball(tarballR2Key, publish.tarball);
    return yield* database.query('staging.insert', (db) =>
      Sql.batch(db, [
        // Reviewers cannot act on an expired stage, so it must not hold the
        // version until the scheduled cleanup removes it.
        ...expireStagedVersion(
          db,
          { packageName: publish.packageName, version: publish.version },
          now,
        ),
        ...stageGuards(db, publish, organization),
        // Claims the name of a new package while the version waits, as npm's
        // placeholder does. Without a local row, passthrough would serve a
        // same-named upstream package to installs in the meantime. Placeholder
        // rows always start `private` so an unapproved public proposal never
        // grants public visibility before activation. The pending flag marks
        // that value as a default the first version may still change.
        db`INSERT INTO "npm_packages" ${db.insert({
          name: publish.packageName,
          normalizedName: publish.normalizedName,
          scope: publish.scope,
          organizationId: organization?.id ?? null,
          visibility: 'private',
          visibilityPending: 1,
          metadataRev,
          createdAt: now,
          updatedAt: now,
        })}
ON CONFLICT ("name") DO NOTHING`,
        db`INSERT INTO "npm_staged_versions" ${db.insert({
          id,
          packageName: publish.packageName,
          version: publish.version,
          tag: Object.keys(publish.distTags)[0] ?? 'latest',
          access,
          shasum: publish.tarball.sha1,
          documentR2Key,
          tarballR2Key,
          stagedByTokenId: token.id,
          actorLabel: token.name,
          actorType: token.kind === 'oidc_session' ? 'automation' : 'user',
          createdAt: now,
        })}`,
        db`INSERT INTO "audit_logs" ${db.insert(
          auditRow({
            actor,
            packageName: publish.packageName,
            version: publish.version,
            eventType: 'npm.package.stage',
            now,
            payload: { stageId: id },
          }),
        )}`,
      ]),
    );
  }).pipe(
    Effect.onExit((exit) =>
      Exit.isFailure(exit) && provesNothingStaged(exit.cause)
        ? storage.deleteQuietly([documentR2Key, tarballR2Key])
        : Effect.void,
    ),
    Effect.catchIf(
      (error) => error._tag === 'DatabaseError' && isUniqueConstraintViolation(error),
      () => versionExists(),
    ),
    Effect.catchIf(
      (error) => error._tag === 'DatabaseError' && isRevisionConflict(error.cause),
      () =>
        (organization === null
          ? Effect.void
          : ensurePublishOrganizationStillActive(organization)
        ).pipe(Effect.andThen(versionExists())),
    ),
  );
  yield* storage.deleteQuietly(expired.flatMap((row) => [row.documentR2Key, row.tarballR2Key]));
  return id;
});

/**
 * Approves a staged version by running the normal publish activation.
 *
 * The stored document is validated again because package ownership, visibility, and limits may have
 * changed while it waited. Approval is a human decision, so trusted publishing session tokens
 * cannot approve, neither can the token that staged the version, and packages whose publish policy
 * restricts automation tokens need an administrator other than the one who staged the version to
 * approve.
 */
export const approveStagedVersion = Effect.fn('approveStagedVersion')(function* (
  token: AuthToken,
  id: string,
  actor: ManagementActor,
) {
  const row = yield* requireStagedVersion(token, id);
  yield* requireHumanReviewer(token);
  // A second pair of eyes: the credential that staged a version cannot also
  // approve it, otherwise a leaked CI token could publish on its own.
  if (row.stagedByTokenId === token.id) {
    return yield* RegistryError.forbidden(
      'a staged version must be approved with a different token than staged it',
    );
  }

  // Under `npm access set mfa=publish` only trusted publishing may publish
  // directly, so approval needs an administrator other than the one who
  // staged the version. Two tokens of the same admin are one person, so they
  // cannot stage and approve around the policy.
  const otherAdmin = isAdminToken(token) && (yield* isOtherAdmin(token, row.stagedByTokenId));
  if (!(yield* publishPolicyAllows(token, row.packageName)) && !otherAdmin) {
    return yield* RegistryError.forbidden(
      "under the package's publish policy a staged version must be approved " +
        'by an administrator other than the one who staged it',
    );
  }

  const storage = yield* ObjectStorage;
  const object = yield* storage.get(row.documentR2Key);
  if (object === null) {
    return yield* RegistryError.create(
      500,
      'storage_error',
      'staged document object missing',
      'E_STORAGE_FAILED',
    );
  }

  const format = object.customMetadata?.format;
  const hasInlineTarball = format !== STAGED_DOCUMENT_FORMAT;
  const parsed = yield* parsePublishDocumentStream(
    asByteStream(object.body),
    hasInlineTarball,
  ).pipe(
    Effect.catchIf(
      (error): error is RegistryError =>
        isRegistryError(error) && error.code === 'E_PUBLISH_INVALID',
      (error) =>
        Effect.logError('staged publish document is unreadable', Cause.fail(error)).pipe(
          Effect.annotateLogs({ event: 'npm.package.stage.document_unreadable', stageId: row.id }),
          Effect.andThen(Effect.fail(stagedDocumentUnreadable())),
        ),
    ),
  );
  const config = yield* RegistryConfig;
  let document: unknown = parsed;
  if (!hasInlineTarball) {
    const tarball = yield* readStoredPublishTarball(row.tarballR2Key, config.maxPublishBytes);
    if (tarball.sha1 !== row.shasum) {
      return yield* stagedDocumentUnreadable();
    }

    document = withStagedTarballData(parsed, tarball) ?? parsed;
  }

  const publish = yield* validatePublishDocument({
    routePackageName: row.packageName,
    document,
    maxPublishBytes: config.maxPublishBytes,
    maxReadmeBytes: config.maxReadmeBytes,
  });
  // Public visibility for a new package is judged by the token that staged
  // the version, not by whoever approves it. If the staging token is gone,
  // the approver is judged instead.
  const stager = row.stagedByTokenId === null ? null : yield* loadTokenById(row.stagedByTokenId);
  yield* activatePublish({
    publish,
    tokenId: token.id,
    requestedBy: stager ?? token,
    actor: token.name,
    ipAddress: actor.ipAddress,
    userAgent: actor.userAgent,
    stageApproval: {
      stageId: row.id,
      ttlSeconds: STAGED_VERSION_TTL_SECONDS,
      approver: token,
      approverSatisfiesStrictPolicy: otherAdmin,
      actor,
    },
  }).pipe(
    Effect.catchTag('PublishActivationError', (error) => Effect.fail(error.toRegistryError())),
  );

  // Staged row deletion and approval audit committed inside the activation batch; delete staged
  // R2 copies only after commit succeeds.
  yield* storage.deleteQuietly([row.documentR2Key, row.tarballR2Key]);
  return undefined;
}, Effect.scoped);

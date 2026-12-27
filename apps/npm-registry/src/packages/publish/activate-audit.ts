import type { DatabaseClient } from '@tarlane/db/d1';
import type { BatchItem } from '@tarlane/db/sql';

import { generatePrefixedId, packages } from '@tarlane/db';
import { Database, DatabaseError, isUniqueConstraintViolation } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { Cause, Effect, Schema } from 'effect';

import type { PublishOrganization } from '../organizations.ts';
import type { PackageActivationRow } from './activate-batch.ts';
import type { ActivatePublishInput, StageApprovalActivation, ValidatedPublish } from './types.ts';

/**
 * Effect D1 batch item used for atomic publish activation statements.
 */
type SqliteBatchItem = BatchItem;

/**
 * Structural guard matching {@link DatabaseError} values.
 */
const isDatabaseError = Schema.is(DatabaseError);

/**
 * Encoder serializing JSON values without calling global `JSON.stringify` in Effect code.
 */
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * Builds the SQL-conditional visibility audit log statement when activation restricts visibility.
 */
export function buildVisibilityAuditStatement(
  client: DatabaseClient,
  input: ActivatePublishInput,
  now: number,
): SqliteBatchItem {
  // The visibility audit row is decided in SQL from the row as it is just before the update, not
  // from the snapshot read above, so a concurrent change cannot make it go missing or name the
  // wrong previous value. It is written only when this publish narrows a package that is not
  // private yet.
  return client`INSERT INTO "audit_logs" ("id", "event_type", "actor_type", "actor_user_id", "actor_token_id", "actor_token_kind", "actor_token_ref", "actor_label", "target_type", "target_id", "artifact_kind", "artifact_name", "artifact_reference", "ip_address", "user_agent", "payload_json", "created_at")
SELECT ${generatePrefixedId('evt')},
  'npm.package.visibility.changed',
  ${input.tokenId === null ? 'system' : 'token'},
  null,
  ${input.tokenId},
  null,
  null,
  ${input.actor ?? input.tokenId},
  'artifact',
  ${input.publish.packageName},
  'npm_package',
  ${input.publish.packageName},
  ${input.publish.version},
  ${input.ipAddress ?? null},
  ${input.userAgent ?? null},
  json_object('previousVisibility', "npm_packages"."visibility", 'visibility', 'private'),
  ${now}
FROM "npm_packages"
WHERE (("npm_packages"."name" = ${input.publish.packageName}) AND ("npm_packages"."visibility" <> ${'private'}))`;
}

/**
 * Builds an organization association audit statement when this publish links a package to an org.
 */
export function buildOrganizationAuditStatements(options: {
  client: DatabaseClient;
  input: ActivatePublishInput;
  attemptId: string;
  publishOrganization: PublishOrganization | null;
  packageActivation: PackageActivationRow | null;
  now: number;
}): Array<SqliteBatchItem> {
  const { client, input, attemptId, publishOrganization, packageActivation, now } = options;
  if (
    publishOrganization === null ||
    (packageActivation !== null && packageActivation.organizationId === publishOrganization.id)
  ) {
    return [];
  }

  return [
    client`INSERT INTO "audit_logs" ${client.insert({
      id: generatePrefixedId('evt'),
      eventType: 'npm.package.organization.associated',
      actorType: input.tokenId === null ? 'system' : 'token',
      actorTokenId: input.tokenId,
      actorLabel: input.actor ?? input.tokenId,
      targetType: 'organization',
      targetId: publishOrganization.id,
      artifactKind: 'npm_package',
      artifactName: input.publish.packageName,
      artifactReference: input.publish.version,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
      payloadJson: encodeJson({
        attemptId,
        organizationId: publishOrganization.id,
        organizationScope: publishOrganization.scope,
        packageName: input.publish.packageName,
        version: input.publish.version,
      }),
      createdAt: now,
    })}`,
  ];
}

/**
 * Audit payload recorded when a package version publish activates.
 */
type PublishAuditPayload = {
  /**
   * Publish attempt identifier.
   */
  attemptId: string;

  /**
   * Dist-tags written by this activation.
   */
  distTags: Record<string, string>;

  /**
   * Owning organization identifier, when the package belongs to an org scope.
   */
  organizationId?: string;

  /**
   * Owning organization scope, when the package belongs to an org scope.
   */
  organizationScope?: string;

  /**
   * Final R2 keys for uploaded provenance attachments.
   */
  provenanceKeys: Array<string>;

  /**
   * Final R2 key for the uploaded tarball.
   */
  tarballKey: string;

  /**
   * Lowercase hex SHA-1 digest of the tarball.
   */
  tarballSha1: string;

  /**
   * SRI SHA-512 integrity string of the tarball.
   */
  tarballIntegrity: string;
};

/**
 * Builds the `npm.package.publish` audit log insert statement.
 */
export function buildPublishAuditStatement(options: {
  client: DatabaseClient;
  input: ActivatePublishInput;
  attemptId: string;
  finalKey: string;
  provenanceFinalKeys: Array<string>;
  publishOrganization: PublishOrganization | null;
  distTagsToWrite: Record<string, string>;
  now: number;
}): SqliteBatchItem {
  const {
    client,
    input,
    attemptId,
    finalKey,
    provenanceFinalKeys,
    publishOrganization,
    distTagsToWrite,
    now,
  } = options;
  const payload: PublishAuditPayload = {
    attemptId,
    distTags: distTagsToWrite,
    provenanceKeys: provenanceFinalKeys,
    tarballKey: finalKey,
    tarballSha1: input.publish.tarball.sha1,
    tarballIntegrity: input.publish.tarball.sha512Integrity,
  };
  if (publishOrganization !== null) {
    payload.organizationId = publishOrganization.id;
    payload.organizationScope = publishOrganization.scope;
  }

  return client`INSERT INTO "audit_logs" ${client.insert({
    id: generatePrefixedId('evt'),
    eventType: 'npm.package.publish',
    actorType: input.tokenId === null ? 'system' : 'token',
    actorTokenId: input.tokenId,
    actorLabel: input.actor ?? input.tokenId,
    targetType: 'artifact',
    targetId: input.publish.packageName,
    artifactKind: 'npm_package',
    artifactName: input.publish.packageName,
    artifactReference: input.publish.version,
    ipAddress: input.ipAddress ?? null,
    userAgent: input.userAgent ?? null,
    payloadJson: encodeJson(payload),
    createdAt: now,
  })}`;
}

/**
 * Builds the `npm.package.stage.approve` audit log insert statement committed alongside atomic
 * staged-version consumption.
 */
export function buildStageApproveAuditStatement(
  client: DatabaseClient,
  input: ActivatePublishInput,
  stageApproval: StageApprovalActivation,
  now: number,
): SqliteBatchItem {
  return client`INSERT INTO "audit_logs" ${client.insert({
    id: generatePrefixedId('evt'),
    eventType: 'npm.package.stage.approve',
    actorType: 'token',
    actorTokenId: stageApproval.actor.tokenId,
    actorLabel: stageApproval.actor.label,
    targetType: 'artifact',
    targetId: input.publish.packageName,
    artifactKind: 'npm_package',
    artifactName: input.publish.packageName,
    artifactReference: input.publish.version,
    ipAddress: stageApproval.actor.ipAddress,
    userAgent: stageApproval.actor.userAgent,
    payloadJson: encodeJson({ stageId: stageApproval.stageId }),
    createdAt: now,
  })}`;
}

/**
 * Whether a failure of the activation batch proves it wrote nothing.
 *
 * Only a unique-constraint violation does: it aborts the whole batch. Any other database failure
 * (D1 reports a connection lost after commit the same way as a rejected statement), an interruption
 * or a defect leaves the outcome unknown.
 */
export function activationRolledBack(cause: Cause.Cause<unknown>): boolean {
  return (
    cause.reasons.length > 0 &&
    cause.reasons.every(
      (reason) =>
        Cause.isFailReason(reason) &&
        isDatabaseError(reason.error) &&
        isUniqueConstraintViolation(reason.error),
    )
  );
}

/**
 * Reads the package identity row used to build one atomic activation batch.
 */
export function readPackageActivationRow(
  packageName: string,
): Effect.Effect<PackageActivationRow | null, DatabaseError, Database> {
  return Database.use((database) =>
    database.query('packages.activationRow', (db) =>
      Sql.first(
        {
          name: packages.fields.name,
          metadataRev: packages.fields.metadataRev,
          visibility: packages.fields.visibility,
          visibilityPending: packages.fields.visibilityPending,
          organizationId: packages.fields.organizationId,
          latestVersion: packages.fields.latestVersion,
          maintainersJson: packages.fields.maintainersJson,
          hasVersions: Schema.Number,
        },
        db`SELECT "npm_packages"."name",
  "npm_packages"."metadata_rev" AS "metadataRev",
  "npm_packages"."visibility",
  "npm_packages"."visibility_pending" AS "visibilityPending",
  "npm_packages"."organization_id" AS "organizationId",
  "npm_packages"."latest_version" AS "latestVersion",
  "npm_packages"."maintainers_json" AS "maintainersJson",
  EXISTS (
    SELECT 1 FROM "npm_package_versions"
    WHERE "npm_package_versions"."package_name" = "npm_packages"."name"
  ) AS "hasVersions"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageName} LIMIT ${1}`,
      ),
    ),
  ).pipe(
    Effect.map((row) =>
      row === undefined
        ? null
        : {
            name: row.name,
            metadataRev: row.metadataRev,
            visibility: row.visibility,
            visibilityPending: row.visibilityPending === 1,
            organizationId: row.organizationId,
            latestVersion: row.latestVersion,
            maintainersJson: row.maintainersJson,
            hasVersions: row.hasVersions === 1,
          },
    ),
  );
}

/**
 * Records who published the version, as npmjs does.
 *
 * `_npmUser` is always set by the registry, never taken from the client.
 */
export function withPublisher(publish: ValidatedPublish, actor: string | null): ValidatedPublish {
  return actor === null
    ? publish
    : { ...publish, manifest: { ...publish.manifest, _npmUser: { name: actor } } };
}

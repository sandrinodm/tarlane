import type { DatabaseClient } from '@tarlane/db/d1';
import type { BatchItem, Fragment } from '@tarlane/db/sql';

import { generatePrefixedId, stagedVersions, users } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { newPackageNameProblem } from '@tarlane/npm';
import { revisionGuard } from '@tarlane/npm/registry';
import { Effect } from 'effect';

import type { AuthToken } from '../../auth/tokens.ts';
import type { PublishOrganization } from '../organizations.ts';
import type { ActivationBatchContext, PackageActivationRow } from './activate-batch.ts';
import type { ActivatePublishInput, StageApprovalActivation } from './types.ts';

import { isAdminToken, publishPolicyAllows } from '../../auth/tokens.ts';
import { RegistryError } from '../../runtime/errors.ts';
import { ensurePublishOrganizationStillActive } from '../organizations.ts';
import { finalAttachmentKey } from './keys.ts';
import {
  PUBLIC_PACKAGE_ADMIN_ONLY,
  PUBLISH_POLICY_BLOCKED,
  PublishActivationError,
  RESTRICT_NEEDS_MANAGE,
} from './types.ts';

/**
 * Verifies new-package naming and admin-only public creation rules whenever a package has no
 * published versions yet (either absent or a versionless staging placeholder).
 */
export function assertNewPackageAllowed(
  input: ActivatePublishInput,
  isNewPackage: boolean,
  attemptId?: string,
): Effect.Effect<void, PublishActivationError> {
  if (!isNewPackage) {
    return Effect.void;
  }

  const attempt = attemptId === undefined ? {} : { attemptId };
  const nameProblem = newPackageNameProblem(input.publish.packageName);
  if (nameProblem !== null) {
    return Effect.fail(
      new PublishActivationError({
        status: 400,
        error: 'publish_invalid',
        reason: nameProblem,
        code: 'E_PUBLISH_INVALID',
        ...attempt,
      }),
    );
  }

  if (
    input.publish.visibility === 'public' &&
    input.requestedBy !== null &&
    input.requestedBy !== undefined &&
    !isAdminToken(input.requestedBy)
  ) {
    return Effect.fail(
      new PublishActivationError({
        status: 403,
        error: 'forbidden',
        reason: PUBLIC_PACKAGE_ADMIN_ONLY,
        code: 'E_FORBIDDEN',
        ...attempt,
      }),
    );
  }

  return Effect.void;
}

/**
 * Refuses a direct publish that would make a public package private when its token cannot manage
 * the package. An approver of a staged version always can, and has seen the requested access.
 */
export function assertMayRestrict(
  input: ActivatePublishInput,
  packageActivation: PackageActivationRow | null,
): Effect.Effect<void, RegistryError> {
  const restrictsPublicPackage =
    input.publish.publishAccess === 'restricted' &&
    packageActivation !== null &&
    packageActivation.hasVersions &&
    packageActivation.visibility === 'public';
  return restrictsPublicPackage &&
    input.stageApproval === undefined &&
    input.requestedBy?.kind === 'oidc_session'
    ? Effect.fail(RegistryError.forbidden(RESTRICT_NEEDS_MANAGE))
    : Effect.void;
}

/**
 * Fails with the reason a batch guard stopped the activation: the organization, the staged version
 * or the publish policy changed. Otherwise the package itself changed, which the caller retries.
 */
export const explainTrippedGuard = Effect.fnUntraced(function* (options: {
  input: ActivatePublishInput;
  attemptId: string;
  publishOrganization: PublishOrganization | null;
  now: number;
}) {
  const { input, attemptId, publishOrganization, now } = options;
  const { packageName, version } = input.publish;
  if (publishOrganization !== null) {
    yield* ensurePublishOrganizationStillActive(publishOrganization);
  }

  if (input.stageApproval !== undefined) {
    yield* recheckStageApprovalAfterGuard(packageName, version, input.stageApproval, now);
  }

  const token = policyBoundPublisher(input);
  if (token !== null && !(yield* publishPolicyAllows(token, packageName))) {
    return yield* RegistryError.forbidden(PUBLISH_POLICY_BLOCKED);
  }

  return yield* new PublishActivationError({
    status: 409,
    error: 'conflict',
    reason: 'package changed during publish, retry the request',
    code: 'E_REVISION_CONFLICT',
    attemptId,
  });
});

/**
 * The token whose direct publish the package's publish policy may refuse. Trusted publishing is
 * always allowed, and a staged version is judged by its approver.
 */
function policyBoundPublisher(input: ActivatePublishInput): AuthToken | null {
  const token = input.requestedBy ?? null;
  return input.stageApproval !== undefined || token?.kind === 'oidc_session' ? null : token;
}

/**
 * Re-checks staged-version existence, TTL, and publish policy after a tripped batch guard so
 * discarded, expired, or policy-blocked approvals fail immediately with the exact domain error.
 */
const recheckStageApprovalAfterGuard = Effect.fnUntraced(function* (
  packageName: string,
  version: string,
  stageApproval: StageApprovalActivation,
  now: number,
) {
  const database = yield* Database;
  const staged = yield* database.query('staging.recheckExists', (db) =>
    Sql.first(
      { id: stagedVersions.fields.id },
      db`SELECT "npm_staged_versions"."id"
FROM "npm_staged_versions"
WHERE (("npm_staged_versions"."id" = ${stageApproval.stageId}) AND ("npm_staged_versions"."package_name" = ${packageName}) AND ("npm_staged_versions"."version" = ${version}) AND ("npm_staged_versions"."created_at" >= ${now - stageApproval.ttlSeconds})) LIMIT ${1}`,
    ),
  );
  if (staged === undefined) {
    return yield* RegistryError.notFound('staged version not found');
  }

  if (yield* publishPolicyAllows(stageApproval.approver, packageName)) {
    return undefined;
  }

  const activeAdmin =
    stageApproval.approverSatisfiesStrictPolicy &&
    stageApproval.approver.ownerUserId !== null &&
    (yield* database.query('staging.recheckApproverRole', (db) =>
      Sql.first(
        { role: users.fields.role },
        db`SELECT "users"."role"
FROM "users"
WHERE (("users"."id" = ${stageApproval.approver.ownerUserId}) AND ("users"."role" = ${'admin'})) LIMIT ${1}`,
      ),
    )) !== undefined;
  if (!activeAdmin) {
    return yield* RegistryError.forbidden(
      "under the package's publish policy a staged version must be approved " +
        'by an administrator other than the one who staged it',
    );
  }

  return undefined;
});

/**
 * Builds the `npm_batch_guards` statements prepended to an activation batch so concurrent revision,
 * placeholder, organization-archive, staged-approval, or attempt-state races roll back atomically.
 */
export function buildActivationGuards(options: {
  client: DatabaseClient;
  input: ActivatePublishInput;
  attemptId: string;
  publishOrganization: PublishOrganization | null;
  packageActivation: PackageActivationRow | null;
  now: number;
}): [BatchItem, ...Array<BatchItem>] {
  const { client, input, attemptId, publishOrganization, packageActivation, now } = options;
  const revision =
    packageActivation === null
      ? client`INSERT INTO npm_batch_guards (reason)
       SELECT 'revision' WHERE EXISTS (SELECT 1 FROM npm_packages WHERE name = ${input.publish.packageName})`
      : revisionGuard(client, input.publish.packageName, packageActivation.metadataRev);
  const guards: Array<BatchItem> = [];
  if (packageActivation !== null && !packageActivation.hasVersions) {
    guards.push(
      client`INSERT INTO npm_batch_guards (reason)
       SELECT 'revision' WHERE EXISTS (SELECT 1 FROM npm_package_versions WHERE package_name = ${input.publish.packageName})`,
    );
  }

  if (publishOrganization !== null) {
    guards.push(
      client`INSERT INTO npm_batch_guards (reason)
       SELECT 'organization' WHERE NOT EXISTS (
         SELECT 1 FROM npm_organizations WHERE id = ${publishOrganization.id} AND status = 'active'
       )`,
    );
  }

  if (input.stageApproval !== undefined) {
    guards.push(...buildStageApprovalGuards(client, input, input.stageApproval, now));
  }

  const publisher = policyBoundPublisher(input);
  if (publisher !== null) {
    guards.push(
      client`INSERT INTO npm_batch_guards (reason)
    SELECT 'publish_policy' WHERE EXISTS (${policyRefusal(input.publish.packageName, publisher)})`,
    );
  }

  guards.push(
    client`INSERT INTO npm_batch_guards (reason)
    SELECT 'attempt' WHERE NOT EXISTS (
      SELECT 1 FROM npm_publish_attempts WHERE id = ${attemptId} AND status = 'r2_uploaded'
    )`,
  );
  return [revision, ...guards];
}

/**
 * Selects the package when its publish policy refuses the token, as `publishPolicyAllows` decides.
 */
function policyRefusal(packageName: string, token: AuthToken): Fragment {
  const automationOverride =
    token.kind === 'automation' ? sql`AND "automation_token_overrides_tfa" <> 1` : sql``;
  return sql`SELECT 1 FROM "npm_packages"
      WHERE "name" = ${packageName}
        AND "publish_requires_tfa" = 1
        ${automationOverride}`;
}

/**
 * Builds the `npm_batch_guards` statements that abort staged-version activation if the staged row
 * is missing or expired, or if the package's publish policy rejects the approver.
 */
function buildStageApprovalGuards(
  client: DatabaseClient,
  input: ActivatePublishInput,
  stageApproval: StageApprovalActivation,
  now: number,
): Array<BatchItem> {
  const stagedExistsGuard = client`INSERT INTO npm_batch_guards (reason)
    SELECT 'stage_missing' WHERE NOT EXISTS (
      SELECT 1 FROM npm_staged_versions
      WHERE id = ${stageApproval.stageId}
        AND package_name = ${input.publish.packageName}
        AND version = ${input.publish.version}
        AND created_at >= ${now - stageApproval.ttlSeconds}
    )`;
  const refusal = policyRefusal(input.publish.packageName, stageApproval.approver);
  const policyGuard =
    stageApproval.approverSatisfiesStrictPolicy && stageApproval.approver.ownerUserId !== null
      ? client`INSERT INTO npm_batch_guards (reason)
    SELECT 'stage_policy' WHERE EXISTS (${refusal}) AND NOT EXISTS (
      SELECT 1 FROM "users"
      WHERE "id" = ${stageApproval.approver.ownerUserId}
        AND "role" = 'admin'
    )`
      : client`INSERT INTO npm_batch_guards (reason)
    SELECT 'stage_policy' WHERE EXISTS (${refusal})`;
  return [stagedExistsGuard, policyGuard];
}

/**
 * Builds the `attachments` insert statements for the tarball and any provenance bundles.
 */
export function buildAttachmentStatements(context: ActivationBatchContext): Array<BatchItem> {
  const { client, input, attemptId, finalKey, artifacts, now } = context;
  const statements: Array<BatchItem> = [
    client`INSERT INTO "npm_attachments" ${client.insert({
      id: generatePrefixedId('att'),
      packageName: input.publish.packageName,
      version: input.publish.version,
      kind: 'tarball',
      attachmentName: input.publish.tarball.attachmentName,
      contentType: input.publish.tarball.contentType,
      r2Key: finalKey,
      length: input.publish.tarball.length,
      sha1: input.publish.tarball.sha1,
      sha512Integrity: input.publish.tarball.sha512Integrity,
      r2Etag: artifacts.finalObject.etag,
      r2Version: artifacts.finalObject.version,
      createdAt: now,
    })}`,
  ];

  for (const attachment of input.publish.provenanceAttachments) {
    const finalProvenanceObject = artifacts.finalProvenanceObjects.find(
      (object) => object.attachmentName === attachment.attachmentName,
    );
    const provenanceR2Key =
      finalProvenanceObject?.finalKey ??
      finalAttachmentKey(input.publish, attachment.attachmentName, attemptId);
    statements.push(
      client`INSERT INTO "npm_attachments" ${client.insert({
        id: generatePrefixedId('att'),
        packageName: input.publish.packageName,
        version: input.publish.version,
        kind: 'provenance',
        attachmentName: attachment.attachmentName,
        contentType: attachment.contentType,
        r2Key: provenanceR2Key,
        length: attachment.length,
        sha1: null,
        sha512Integrity: null,
        r2Etag: finalProvenanceObject?.object.etag ?? null,
        r2Version: finalProvenanceObject?.object.version ?? null,
        createdAt: now,
      })}`,
    );
  }

  return statements;
}

/**
 * Builds `dist_tags` upsert statements for every tag attached to this publish.
 */
export function buildDistTagStatements(
  client: DatabaseClient,
  packageName: string,
  distTagsToWrite: Record<string, string>,
  now: number,
): Array<BatchItem> {
  return Object.entries(distTagsToWrite).map(
    ([tag, version]) =>
      client`INSERT INTO "npm_dist_tags" ${client.insert({ packageName, tag, version, createdAt: now, updatedAt: now })}
ON CONFLICT ("package_name", "tag") DO UPDATE SET ${Sql.assignments({ version, updatedAt: now })}`,
  );
}

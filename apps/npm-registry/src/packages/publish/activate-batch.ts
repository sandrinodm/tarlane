import type { DatabaseClient } from '@tarlane/db/d1';
import type { BatchItem, Fragment } from '@tarlane/db/sql';
import type { JsonObject } from '@tarlane/npm';

import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { buildManifestSummary } from '@tarlane/npm';
import { Schema } from 'effect';

import type { PublishOrganization } from '../organizations.ts';
import type { PackageVisibility } from '../visibility.ts';
import type { ActivatePublishInput } from './types.ts';

import { parseJsonArray } from '../../runtime/json.ts';
import { changeEventFields } from '../change-events.ts';
import {
  buildOrganizationAuditStatements,
  buildPublishAuditStatement,
  buildStageApproveAuditStatement,
  buildVisibilityAuditStatement,
} from './activate-audit.ts';
import {
  buildActivationGuards,
  buildAttachmentStatements,
  buildDistTagStatements,
} from './activate-guards.ts';
import { jsonStringOrNull } from './fields.ts';
import { readmeContentType } from './keys.ts';

/**
 * Effect D1 batch item used for atomic publish activation statements.
 */
export type SqliteBatchItem = BatchItem;

/**
 * Package row fields needed while activating one publish.
 */
export type PackageActivationRow = {
  /**
   * Human-readable or npm-visible package name.
   */
  name: string;

  /**
   * Current npm metadata revision.
   */
  metadataRev: string;

  /**
   * Current package visibility.
   */
  visibility: PackageVisibility;

  /**
   * Whether `visibility` is only the default of a staging placeholder, not somebody's choice.
   */
  visibilityPending: boolean;

  /**
   * Owning organization stored on the package row when present.
   */
  organizationId: string | null;

  /**
   * Version the `latest` dist-tag points at, or null when none exists.
   */
  latestVersion: string | null;

  /**
   * Stored maintainer list JSON.
   */
  maintainersJson: string;

  /**
   * Whether the package already has at least one row in `npm_package_versions`. Versionless
   * placeholder rows inserted during staging report `false`.
   */
  hasVersions: boolean;
};

/**
 * Final R2 object references written during the artifact upload phase of activation.
 */
export type UploadedPublishArtifacts = {
  /**
   * Stored R2 metadata for the final tarball object.
   */
  finalObject: R2Object;

  /**
   * Stored R2 metadata for each uploaded provenance bundle.
   */
  finalProvenanceObjects: Array<{
    attachmentName: string;
    finalKey: string;
    object: R2Object;
  }>;

  /**
   * R2 key of the version-scoped README, or null when the publish has no README.
   */
  readmeKey: string | null;

  /**
   * Resolved README filename used for storage and content-type detection.
   */
  readmeName: string;

  /**
   * Encoded README byte length, or null when no README was uploaded.
   */
  readmeLength: number | null;
};

/**
 * Inputs required to assemble the atomic D1 activation batch.
 */
export type ActivationBatchContext = {
  /**
   * Effect SQL client used to construct batch statements.
   */
  client: DatabaseClient;

  /**
   * Validated publish input with publisher metadata applied.
   */
  input: ActivatePublishInput;

  /**
   * Publish attempt row id.
   */
  attemptId: string;

  /**
   * Final R2 key of the tarball object.
   */
  finalKey: string;

  /**
   * Provenance final R2 keys for audit payload recording.
   */
  provenanceFinalKeys: Array<string>;

  /**
   * Uploaded R2 objects referenced by the D1 rows.
   */
  artifacts: UploadedPublishArtifacts;

  /**
   * Owning organization when the package belongs to a scope, or null.
   */
  publishOrganization: PublishOrganization | null;

  /**
   * Existing package activation row, or null on initial publish.
   */
  packageActivation: PackageActivationRow | null;

  /**
   * True if any activation read found a new package without a chosen visibility and resolved
   * private visibility.
   */
  startedPrivate: boolean;

  /**
   * Next metadata revision allocated for this activation.
   */
  metadataRev: string;

  /**
   * Optional registry ECDSA signature for `dist.signatures`.
   */
  signature: { sig: string; keyid: string } | null;

  /**
   * Current Unix timestamp in seconds.
   */
  now: number;
};

/**
 * Encoder serializing JSON values without calling global `JSON.stringify` in Effect code.
 */
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * Builds the non-empty D1 batch that atomically activates a published package version.
 */
export function buildActivationBatch(
  context: ActivationBatchContext,
): [SqliteBatchItem, ...Array<SqliteBatchItem>] {
  const { client, input, packageActivation, publishOrganization, metadataRev, now } = context;
  const isNewPackage = packageActivation === null || !packageActivation.hasVersions;
  const distTagsToWrite = resolveDistTagsToWrite(input, packageActivation);
  const becomesLatest = distTagsToWrite.latest === input.publish.version;
  const maintainersJson = resolveMaintainersJson(input, packageActivation);
  const publishedTag = resolvePublishedTag(distTagsToWrite, input.publish.version);
  const publishEvent = changeEventFields(metadataRev, 'package:publish', {
    version: input.publish.version,
    'dist-tag': publishedTag,
  });
  const restrictsVisibility =
    input.publish.publishAccess === 'restricted' || context.startedPrivate;
  const updatedVisibility = resolveUpdatedVisibility({
    packageActivation,
    publishVisibility: input.publish.visibility,
    restrictsVisibility,
  });
  const [firstGuard, ...restGuards] = buildActivationGuards({
    client,
    input,
    attemptId: context.attemptId,
    publishOrganization,
    packageActivation,
    now,
  });
  const stageCommitStatements = buildStageCommitStatements(client, input, now);
  const upsertPackageStatement = buildPackageInsertStatement({
    client,
    input,
    publishOrganization,
    maintainersJson,
    metadataRev,
    publishEvent,
    now,
  });
  const updatePackageMetadataStatement = buildPackageUpdateStatement({
    client,
    input,
    publishOrganization,
    maintainersJson,
    metadataRev,
    publishEvent,
    now,
    updateLatestFields: becomesLatest || isNewPackage,
    updatedVisibility,
  });
  return [
    firstGuard,
    ...restGuards,
    upsertPackageStatement,
    ...(restrictsVisibility ? [buildVisibilityAuditStatement(client, input, now)] : []),
    buildVersionInsertStatement(context, maintainersJson),
    updatePackageMetadataStatement,
    ...buildAttachmentStatements(context),
    ...buildDistTagStatements(client, input.publish.packageName, distTagsToWrite, now),
    ...buildOrganizationAuditStatements({
      client,
      input,
      attemptId: context.attemptId,
      publishOrganization,
      packageActivation,
      now,
    }),
    client`UPDATE "npm_publish_attempts" SET "status" = ${'active'}, "r2_key" = ${context.finalKey}, "finished_at" = ${now}
WHERE "npm_publish_attempts"."id" = ${context.attemptId}`,
    buildPublishAuditStatement({
      client,
      input,
      attemptId: context.attemptId,
      finalKey: context.finalKey,
      provenanceFinalKeys: context.provenanceFinalKeys,
      publishOrganization,
      distTagsToWrite,
      now,
    }),
    ...stageCommitStatements,
  ];
}

/**
 * Decides whether activation writes `visibility` on `npm_packages`.
 *
 * A public first version promotes a placeholder only while nobody has chosen its visibility. That
 * is decided in SQL, so a choice made after the activation row was read is kept too.
 */
function resolveUpdatedVisibility(options: {
  packageActivation: PackageActivationRow | null;
  publishVisibility: PackageVisibility;
  restrictsVisibility: boolean;
}): PackageVisibility | Fragment | undefined {
  if (options.restrictsVisibility) {
    return 'private';
  }

  if (
    options.packageActivation !== null &&
    !options.packageActivation.hasVersions &&
    options.publishVisibility === 'public'
  ) {
    return sql`CASE WHEN "visibility_pending" = 1 THEN 'public' ELSE "visibility" END`;
  }

  return undefined;
}

/**
 * Builds the `npm_packages` insert statement used on initial publish.
 */
function buildPackageInsertStatement(options: {
  client: DatabaseClient;
  input: ActivatePublishInput;
  publishOrganization: PublishOrganization | null;
  maintainersJson: string;
  metadataRev: string;
  publishEvent: ReturnType<typeof changeEventFields>;
  now: number;
}): SqliteBatchItem {
  const { client, input, publishOrganization, maintainersJson, metadataRev, publishEvent, now } =
    options;
  return client`INSERT INTO "npm_packages" ${client.insert({
    name: input.publish.packageName,
    normalizedName: input.publish.normalizedName,
    scope: input.publish.scope,
    organizationId: publishOrganization?.id ?? null,
    visibility: input.publish.visibility,
    description: input.publish.packageMetadata.description,
    readme: null,
    readmeR2Key: null,
    readmeFilename: input.publish.packageMetadata.readmeFilename,
    homepage: input.publish.packageMetadata.homepage,
    repositoryJson: input.publish.packageMetadata.repositoryJson,
    keywordsJson: input.publish.packageMetadata.keywordsJson,
    license: input.publish.packageMetadata.license,
    authorJson: input.publish.packageMetadata.authorJson,
    maintainersJson,
    metadataRev,
    ...publishEvent,
    createdAt: now,
    updatedAt: now,
  })}
ON CONFLICT ("name") DO NOTHING`;
}

/**
 * Builds the staged-row deletion and approval audit statements committed atomically on approval.
 */
function buildStageCommitStatements(
  client: DatabaseClient,
  input: ActivatePublishInput,
  now: number,
): Array<SqliteBatchItem> {
  if (input.stageApproval === undefined) {
    return [];
  }

  return [
    client`DELETE FROM "npm_staged_versions"
WHERE "npm_staged_versions"."id" = ${input.stageApproval.stageId}`,
    buildStageApproveAuditStatement(client, input, input.stageApproval, now),
  ];
}

/**
 * Computes the dist-tags written by this activation, guaranteeing `latest` on the first version.
 */
function resolveDistTagsToWrite(
  input: ActivatePublishInput,
  packageActivation: PackageActivationRow | null,
) {
  // npmjs guarantees a `latest` tag: a package's first version (or one
  // published while no latest exists) becomes latest even with `--tag`.
  const result = { ...input.publish.distTags };
  if (result.latest === undefined && (packageActivation?.latestVersion ?? null) === null) {
    result.latest = input.publish.version;
  }

  return result;
}

/**
 * Resolves the maintainers JSON array kept on the package and summarized into the version row.
 */
function resolveMaintainersJson(
  input: ActivatePublishInput,
  packageActivation: PackageActivationRow | null,
): string {
  if (input.publish.packageMetadata.maintainersJson !== null) {
    return input.publish.packageMetadata.maintainersJson;
  }

  if (packageActivation !== null && parseJsonArray(packageActivation.maintainersJson).length > 0) {
    return packageActivation.maintainersJson;
  }

  const actor = input.actor;
  return encodeJson(actor === null || actor === undefined ? [] : [{ name: actor }]);
}

/**
 * Chooses the primary dist-tag reported in the `package:publish` change event.
 */
function resolvePublishedTag(distTagsToWrite: Record<string, string>, version: string): string {
  if (distTagsToWrite.latest === version) {
    return 'latest';
  }

  return (
    Object.entries(distTagsToWrite).find(([, taggedVersion]) => taggedVersion === version)?.[0] ??
    'latest'
  );
}

/**
 * Builds the `package_versions` insert statement for the newly published version.
 */
function buildVersionInsertStatement(
  context: ActivationBatchContext,
  maintainersJson: string,
): SqliteBatchItem {
  const { client, input, attemptId, artifacts, signature, now } = context;
  const manifest = input.publish.manifest;
  return client`INSERT INTO "npm_package_versions" ${client.insert({
    packageName: input.publish.packageName,
    version: input.publish.version,
    status: 'active',
    manifestJson: encodeJson(manifest),
    manifestSummaryJson: encodeJson(
      buildManifestSummary({
        manifest,
        maintainers: parseJsonArray(maintainersJson),
      }),
    ),
    abbreviatedManifestJson: encodeJson(input.publish.abbreviatedManifest),
    description: stringFromManifest(manifest, 'description'),
    keywordsJson: jsonObjectOrArrayString(manifest.keywords, []),
    dependenciesJson: jsonObjectOrArrayString(manifest.dependencies, {}),
    devDependenciesJson: jsonObjectOrArrayString(manifest.devDependencies, {}),
    peerDependenciesJson: jsonObjectOrArrayString(manifest.peerDependencies, {}),
    optionalDependenciesJson: jsonObjectOrArrayString(manifest.optionalDependencies, {}),
    license: stringFromManifest(manifest, 'license'),
    gitHead: stringFromManifest(manifest, 'gitHead'),
    readmeR2Key: artifacts.readmeKey,
    readmeFilename: artifacts.readmeKey === null ? null : artifacts.readmeName,
    readmeContentType:
      artifacts.readmeKey === null ? null : readmeContentType(artifacts.readmeName),
    readmeLength: artifacts.readmeLength,
    npmUserJson: jsonStringOrNull(manifest._npmUser),
    registrySignature: signature?.sig ?? null,
    registrySignatureKeyId: signature?.keyid ?? null,
    publishedByTokenId: input.tokenId,
    publishAttemptId: attemptId,
    createdAt: now,
    activatedAt: now,
  })}`;
}

/**
 * Builds the `packages` metadata update statement, preserving non-latest package fields and
 * restricting visibility without ever widening it back to public.
 */
function buildPackageUpdateStatement(options: {
  client: DatabaseClient;
  input: ActivatePublishInput;
  publishOrganization: PublishOrganization | null;
  maintainersJson: string;
  metadataRev: string;
  publishEvent: ReturnType<typeof changeEventFields>;
  now: number;
  updateLatestFields: boolean;
  updatedVisibility: PackageVisibility | Fragment | undefined;
}): SqliteBatchItem {
  const { client, input, publishOrganization, maintainersJson, metadataRev, publishEvent, now } =
    options;
  const latestFields = options.updateLatestFields
    ? {
        description: input.publish.packageMetadata.description,
        readme: null,
        readmeR2Key: null,
        readmeFilename: input.publish.packageMetadata.readmeFilename,
        homepage: input.publish.packageMetadata.homepage,
        repositoryJson: input.publish.packageMetadata.repositoryJson,
        keywordsJson: input.publish.packageMetadata.keywordsJson,
        license: input.publish.packageMetadata.license,
        authorJson: input.publish.packageMetadata.authorJson,
      }
    : {};
  const baseUpdate = {
    ...latestFields,
    maintainersJson,
    scope: input.publish.scope,
    organizationId: publishOrganization?.id ?? null,
    metadataRev,
    ...publishEvent,
    updatedAt: now,
  };
  // Only a restriction or initial activation of an admin-approved staging placeholder writes
  // visibility. Existing published packages keep whatever the database holds now.
  const setValues =
    options.updatedVisibility === undefined
      ? baseUpdate
      : { ...baseUpdate, visibility: options.updatedVisibility };
  return client`UPDATE "npm_packages" SET ${Sql.assignments(setValues)}
WHERE "npm_packages"."name" = ${input.publish.packageName}`;
}

/**
 * Shapes manifest data for npm publish activation. The helper separates npm-facing package JSON
 * from internal storage details.
 */
function stringFromManifest(manifest: JsonObject, field: string): string | null {
  const value = manifest[field];
  return typeof value === 'string' ? value : null;
}

/**
 * Serializes a manifest object or array field, falling back to an empty container when absent or
 * non-object.
 */
function jsonObjectOrArrayString(
  value: unknown,
  fallback: Record<string, never> | Array<never>,
): string {
  return encodeJson(value !== null && typeof value === 'object' ? value : fallback);
}

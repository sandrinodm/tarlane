import type { Insert } from '@tarlane/db';
import type { NpmDistTagError } from '@tarlane/npm/registry';

import { distTags, generatePrefixedId, packages, packageVersions } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { isValidSemverRange, isValidSemverVersion } from '@tarlane/npm';
import { mutateNpmDistTag } from '@tarlane/npm/registry';
import { Effect, Schema } from 'effect';

import type { JsonRecord } from '../../runtime/json.ts';

import { RegistryError } from '../../runtime/errors.ts';
import { isJsonRecord } from '../../runtime/json.ts';
import { unixSeconds } from '../../runtime/time.ts';
import { Search } from '../search/index.ts';
import {
  activeVersions,
  attachmentRequired,
  auditRow,
  auditStatement,
  invalid,
  packageNameMismatch,
  requirePackage,
  requireRevision,
  revisionConflict,
} from './helpers.ts';
import { applyDeprecations, yankVersions } from './unpublish.ts';

export { applyDeprecations } from './unpublish.ts';

/**
 * Reason for a publish document that does not list its versions.
 */
const MISSING_VERSIONS_REASON = 'publish document must include versions';

/**
 * Longest dist-tag name accepted.
 */
const MAX_TAG_NAME_LENGTH = 64;

/**
 * Actor attribution for CLI package management changes.
 */
export type ManagementActor = {
  /**
   * Registry token that authorized the change.
   */
  tokenId: string;

  /**
   * Token label recorded in audit events.
   */
  label: string;

  /**
   * Request IP address, when known.
   */
  ipAddress: string | null;

  /**
   * Request user agent, when known.
   */
  userAgent: string | null;
};

/**
 * Lists a package's dist-tags as npm's `{ tag: version }` map.
 */
export const listDistTags = Effect.fn('listDistTags')(function* (normalizedName: string) {
  const database = yield* Database;
  const rows = yield* database.query('management.distTags', (db) =>
    Sql.rows(
      {
        visibility: packages.fields.visibility,
        tag: Schema.NullOr(distTags.fields.tag),
        version: Schema.NullOr(distTags.fields.version),
      },
      db`SELECT "npm_packages"."visibility", "npm_dist_tags"."tag", "npm_dist_tags"."version"
FROM "npm_packages"
LEFT JOIN "npm_dist_tags" ON "npm_dist_tags"."package_name" = "npm_packages"."name"
WHERE "npm_packages"."normalized_name" = ${normalizedName}
ORDER BY "npm_dist_tags"."tag"`,
    ),
  );
  const first = rows[0];
  if (first === undefined) {
    return null;
  }

  return {
    visibility: first.visibility,
    tags: Object.fromEntries(
      rows.flatMap(({ tag, version }) => (tag === null ? [] : [[tag, version]])),
    ),
  };
});

/**
 * Points a dist-tag at an active version, as `npm dist-tag add` does.
 */
export const setDistTag = Effect.fn('setDistTag')(function* (
  packageName: string,
  tag: string,
  version: unknown,
  actor: ManagementActor,
) {
  if (!isValidTagName(tag)) {
    return yield* invalid('dist-tag name is invalid');
  }

  if (typeof version !== 'string' || !isValidSemverVersion(version)) {
    return yield* invalid('dist-tag must point at a version');
  }

  yield* mutateNpmDistTag({
    operation: 'set',
    packageName,
    tag,
    version,
    actor: auditRow(actor, packageName, version),
    now: yield* unixSeconds,
    eventId: generatePrefixedId('evt'),
  }).pipe(Effect.catchTag('NpmDistTagError', distTagFailure));
  if (tag === 'latest') {
    const search = yield* Search;
    yield* search.reindex(packageName);
  }

  return undefined;
});

/**
 * Removes a dist-tag, as `npm dist-tag rm` does. `latest` cannot be removed.
 */
export const removeDistTag = Effect.fn('removeDistTag')(function* (
  packageName: string,
  tag: string,
  actor: ManagementActor,
) {
  if (tag === 'latest') {
    return yield* invalid('the latest dist-tag cannot be removed');
  }

  yield* mutateNpmDistTag({
    operation: 'remove',
    packageName,
    tag,
    requireExisting: true,
    actor: auditRow(actor, packageName, null),
    now: yield* unixSeconds,
    eventId: generatePrefixedId('evt'),
  }).pipe(Effect.catchTag('NpmDistTagError', distTagFailure));
  return undefined;
});

/**
 * Renders shared dist-tag failures through the npm error envelope.
 */
function distTagFailure(error: NpmDistTagError): Effect.Effect<never, RegistryError> {
  if (error.reason === 'package_not_found') {
    return Effect.fail(RegistryError.notFound('package not found'));
  }

  if (error.reason === 'version_not_found') {
    return Effect.fail(RegistryError.notFound('version not found'));
  }

  if (error.reason === 'tag_not_found') {
    return Effect.fail(RegistryError.notFound('dist-tag not found'));
  }

  return Effect.fail(revisionConflict());
}

/**
 * Updates the publish policy set by `npm access set mfa=...`.
 *
 * Fields left undefined keep their current value.
 */
export const setPublishPolicy = Effect.fn('setPublishPolicy')(function* (
  packageName: string,
  policy: {
    publishRequiresTfa: boolean | undefined;
    automationTokenOverridesTfa: boolean | undefined;
  },
  actor: ManagementActor,
) {
  yield* requirePackage(packageName);
  const database = yield* Database;
  const changes: Partial<Insert<typeof packages>> = {};
  if (policy.publishRequiresTfa !== undefined) {
    changes.publishRequiresTfa = policy.publishRequiresTfa ? 1 : 0;
  }

  if (policy.automationTokenOverridesTfa !== undefined) {
    changes.automationTokenOverridesTfa = policy.automationTokenOverridesTfa ? 1 : 0;
  }

  const now = yield* unixSeconds;
  yield* database.query('management.setPublishPolicy', (db) =>
    Sql.batch(db, [
      db`UPDATE "npm_packages" SET ${Sql.assignments({ ...changes, updatedAt: now })}
WHERE "npm_packages"."name" = ${packageName}`,
      auditStatement({
        db,
        actor,
        packageName,
        reference: null,
        eventType: 'npm.package.publish_policy.set',
        payload: {
          publishRequiresTfa: policy.publishRequiresTfa,
          automationTokenOverridesTfa: policy.automationTokenOverridesTfa,
        },
        now,
      }),
    ]),
  );
});

/**
 * Checks whether a PUT document is a metadata update rather than a publish.
 *
 * `npm deprecate` re-sends the whole packument without attachments; a real publish always carries
 * exactly one tarball attachment.
 */
export function isMetadataUpdateDocument(document: unknown): document is JsonRecord {
  if (!isJsonRecord(document)) {
    return false;
  }

  const rawAttachments = document._attachments;
  if (rawAttachments === undefined) {
    return true;
  }

  return isJsonRecord(rawAttachments) && Object.keys(rawAttachments).length === 0;
}

/**
 * Applies an `npm unpublish pkg@version` packument.
 */
export const unpublishVersions = Effect.fn('unpublishVersions')(function* (
  packageName: string,
  rev: string,
  document: unknown,
  actor: ManagementActor,
) {
  if (!isMetadataUpdateDocument(document)) {
    return yield* invalid('unpublish documents cannot carry attachments');
  }

  // `npm owner add|rm` PUTs `{ _id, _rev, maintainers }`. Package access is
  // granted with tokens in the dashboard, not through npm owners.
  if (document.versions === undefined && document.maintainers !== undefined) {
    return yield* RegistryError.create(
      501,
      'not_implemented',
      'package owners are managed in the Tarlane dashboard',
      'E_DASHBOARD_ONLY',
    );
  }

  if (document.name !== packageName) {
    return yield* packageNameMismatch();
  }

  if (!isJsonRecord(document.versions)) {
    return yield* invalid(MISSING_VERSIONS_REASON);
  }

  const packageRow = yield* requireRevision(packageName, rev);
  const active = yield* activeVersions(packageName);
  const kept = new Set(Object.keys(document.versions));
  const unknown = [...kept].find((version) => !active.some((row) => row.version === version));
  if (unknown !== undefined) {
    return yield* attachmentRequired();
  }

  const removed = active.filter((row) => !kept.has(row.version)).map((row) => row.version);
  if (removed.length === 0) {
    yield* applyDeprecations(packageName, { ...document, _rev: rev }, actor);
    return [];
  }

  const remaining = active.filter((row) => kept.has(row.version));
  const rawDistTags = document['dist-tags'];
  const requestedLatest = isJsonRecord(rawDistTags) ? rawDistTags.latest : undefined;
  const latest =
    typeof requestedLatest === 'string' && kept.has(requestedLatest)
      ? requestedLatest
      : (remaining.at(-1)?.version ?? null);
  yield* yankVersions(packageRow, removed, latest, actor);
  return removed;
});

/**
 * Unpublishes every version of a package, as `npm unpublish pkg --force` does with `DELETE
 * /{pkg}/-rev/{rev}`.
 */
export const unpublishPackage = Effect.fn('unpublishPackage')(function* (
  packageName: string,
  rev: string,
  actor: ManagementActor,
) {
  const packageRow = yield* requireRevision(packageName, rev);
  const versions = (yield* activeVersions(packageName)).map((row) => row.version);
  if (versions.length > 0) {
    yield* yankVersions(packageRow, versions, null, actor);
  }

  return versions;
});

/**
 * Confirms a tarball delete sent by `npm unpublish pkg@version`.
 */
export const confirmTarballRemoval = Effect.fn('confirmTarballRemoval')(function* (
  packageName: string,
  tarballName: string,
  rev: string,
) {
  yield* requireRevision(packageName, rev);
  const database = yield* Database;
  const row = yield* database.query('management.tarballVersion', (db) =>
    Sql.first(
      { status: packageVersions.fields.status },
      db`SELECT "npm_package_versions"."status"
FROM "npm_attachments"
INNER JOIN "npm_package_versions" ON (("npm_package_versions"."package_name" = "npm_attachments"."package_name") AND ("npm_package_versions"."version" = "npm_attachments"."version"))
WHERE (("npm_attachments"."package_name" = ${packageName}) AND ("npm_attachments"."kind" = ${'tarball'}) AND ("npm_attachments"."attachment_name" = ${tarballName})) LIMIT ${1}`,
    ),
  );
  if (row === undefined) {
    return yield* RegistryError.notFound('tarball not found');
  }

  if (row.status === 'active') {
    return yield* RegistryError.create(
      409,
      'conflict',
      'unpublish the version before deleting its tarball',
      'E_VERSION_ACTIVE',
    );
  }

  return undefined;
});

/**
 * Checks a dist-tag name the way npm does: no slashes, no leading dot, and nothing that parses as a
 * semver range (which includes versions), since `pkg@<tag>` must stay unambiguous.
 */
function isValidTagName(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_TAG_NAME_LENGTH &&
    !value.startsWith('.') &&
    encodeURIComponent(value) === value &&
    !isValidSemverRange(value)
  );
}

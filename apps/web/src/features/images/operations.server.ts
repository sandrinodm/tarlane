import { requireAdminRole } from '@/server/auth/roles.server.ts';
import { decodeInput } from '@/server/runtime/bridge.server.ts';
import { WebConfig } from '@/server/runtime/config.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { WebError } from '@/server/runtime/errors.server.ts';
import { ResponseHeaders } from '@/server/runtime/request.server.ts';
import { DockerGrants } from '@/server/services/docker-repository-grants.service.ts';
import { nowSeconds } from '@/server/utils.server.ts';
import { Ids } from '@tarlane/crypto';
import { dockerManifests, dockerRepositories, dockerTags } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { parseDigest, parseReference, parseRepositoryName } from '@tarlane/oci';
import { Effect, Schema, SchemaTransformation } from 'effect';

import type { DockerImageDetail } from './model.ts';

import {
  DETAIL_MAX_LIMIT,
  loadRepositoryDetailRows,
  repositoryInventory,
  repositoryTotals,
  summarizeRepository,
} from './queries.server.ts';

/**
 * Message shown when a Docker delete is attempted while deletes are switched off.
 */
const DOCKER_DELETE_DISABLED_MESSAGE = 'Docker delete is disabled.';

/**
 * Message shown when a manifest cannot be deleted because a multi-platform image still uses it.
 */
const DOCKER_MANIFEST_REFERENCED_MESSAGE =
  'This manifest is part of a multi-platform image. Delete that image first.';

/**
 * Cache header for responses that carry per-user image data.
 */
const PRIVATE_NO_STORE_CACHE_CONTROL = 'private, no-store';

/**
 * Trims a string before the checks that follow, as zod's `.trim()` did.
 */
const TrimmedString = Schema.String.pipe(Schema.decode(SchemaTransformation.trim()));

/**
 * Repository name field shared by every Docker image request.
 */
const RepositoryField = TrimmedString.check(
  Schema.makeFilter(
    (value: string) => parseRepositoryName(value) !== null || 'Invalid Docker repository name',
  ),
);

/**
 * Image Detail Schema.
 */
const ImageDetailSchema = Schema.Struct({
  /**
   * Validated Docker repository name.
   */
  repository: RepositoryField,

  /**
   * Optional active tab; when set, only that tab's collection is queried.
   */
  tab: Schema.optional(Schema.Literals(['tags', 'manifests', 'pushes', 'access'])),

  /**
   * Optional keyset cursor for older tags.
   */
  tagsBefore: Schema.optional(
    Schema.Struct({
      /**
       * Update timestamp of the last seen tag.
       */
      updatedAt: Schema.Number.check(Schema.isInt()),

      /**
       * Tag name used to break timestamp ties.
       */
      tag: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
    }),
  ),

  /**
   * Optional maximum tags to return per page.
   */
  tagsLimit: Schema.optional(
    Schema.Number.check(
      Schema.isInt(),
      Schema.isBetween({ minimum: 1, maximum: DETAIL_MAX_LIMIT }),
    ),
  ),

  /**
   * Optional keyset cursor for older manifests.
   */
  manifestsBefore: Schema.optional(
    Schema.Struct({
      /**
       * Creation timestamp of the last seen manifest.
       */
      createdAt: Schema.Number.check(Schema.isInt()),

      /**
       * Digest used to break timestamp ties.
       */
      digest: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
    }),
  ),

  /**
   * Optional maximum manifests to return per page.
   */
  manifestsLimit: Schema.optional(
    Schema.Number.check(
      Schema.isInt(),
      Schema.isBetween({ minimum: 1, maximum: DETAIL_MAX_LIMIT }),
    ),
  ),
});

/**
 * Delete Tag Schema.
 */
const DeleteTagSchema = Schema.Struct({
  ...ImageDetailSchema.fields,

  /**
   * Docker tag name to remove.
   */
  tag: TrimmedString.check(
    Schema.makeFilter(
      (value: string) => parseReference(value)?.type === 'tag' || 'Invalid Docker tag',
    ),
  ),
});

/**
 * Delete Manifest Schema.
 */
const DeleteManifestSchema = Schema.Struct({
  ...ImageDetailSchema.fields,

  /**
   * Content digest of the manifest to soft-delete.
   */
  digest: Schema.String.check(
    Schema.makeFilter(
      (value: string) => parseDigest(value) !== null || 'Invalid Docker manifest digest',
    ),
  ),
});

/**
 * Repository visibility update schema.
 */
const VisibilitySchema = Schema.Struct({
  ...ImageDetailSchema.fields,

  /**
   * Target repository visibility mode.
   */
  visibility: Schema.Literals(['public', 'private']),
});

/**
 * Bound the response even when no search filter is supplied.
 */
const INVENTORY_LIMIT = 100;

/**
 * Cursor values are data, never fragments of a SQL expression.
 */
const InventorySchema = Schema.Struct({
  /**
   * Literal substring of the repository name.
   */
  search: Schema.String.check(Schema.isMaxLength(255)),

  /**
   * Repository name used to break timestamp ties.
   */
  after: Schema.optional(RepositoryField),

  /**
   * Last row's update time.
   */
  updatedAt: Schema.optional(Schema.Number.check(Schema.isInt())),
});

/**
 * Read one page and a sentinel row so a final page never shows a dead link.
 */
export const searchDockerImagesHandler = Effect.fn('dockerImages.searchDockerImagesHandler')(
  function* (input: unknown) {
    yield* (yield* CurrentUser).required;
    yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE_CACHE_CONTROL);
    const data = yield* decodeInput(InventorySchema)(input);
    const results = yield* repositoryInventory(data, INVENTORY_LIMIT + 1);
    return { items: results.slice(0, INVENTORY_LIMIT), hasMore: results.length > INVENTORY_LIMIT };
  },
);

/**
 * Lists Docker repositories for the dashboard image inventory.
 *
 * Any signed-in user may list; the response is marked private.
 */
export const listDockerImagesHandler = Effect.fn('dockerImages.listDockerImagesHandler')(
  function* () {
    yield* (yield* CurrentUser).required;
    yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE_CACHE_CONTROL);
    return yield* repositoryInventory({}, INVENTORY_LIMIT);
  },
);

/**
 * Load registry-wide counters without scanning image details in the Worker.
 */
export const dockerTotalsHandler = Effect.fn('dockerImages.dockerTotalsHandler')(function* () {
  yield* (yield* CurrentUser).required;
  return (yield* repositoryTotals) ?? { repositories: 0, tags: 0, storageBytes: 0 };
});

/**
 * Returns dashboard detail for one Docker repository.
 *
 * Any signed-in user may read; the viewer's own role is part of the answer.
 */
export const getDockerImageDetailHandler = Effect.fn('dockerImages.getDockerImageDetailHandler')(
  function* (input: unknown) {
    const data = yield* decodeInput(ImageDetailSchema)(input);
    const viewer = yield* (yield* CurrentUser).required;
    yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE_CACHE_CONTROL);
    const summary = yield* summarizeRepository(data.repository);
    if (summary === null) {
      return null;
    }

    const { tags, tagsHasMore, manifests, manifestsHasMore, pushAttempts } =
      yield* loadRepositoryDetailRows(data.repository, {
        tab: data.tab,
        tagsBefore: data.tagsBefore,
        tagsLimit: data.tagsLimit,
        manifestsBefore: data.manifestsBefore,
        manifestsLimit: data.manifestsLimit,
      });
    const viewerRole = yield* (yield* DockerGrants).viewerRole(viewer, data.repository);
    const deleteEnabled = (yield* WebConfig).dockerDeleteEnabled;
    return {
      ...summary,
      deleteEnabled,
      viewerRole,
      tags,
      tagsHasMore,
      manifests,
      manifestsHasMore,
      pushAttempts,
    } satisfies DockerImageDetail;
  },
);

/**
 * Removes a mutable Docker tag pointer from dashboard management.
 *
 * Guarded by the repository access check (administrators and any grant covering the repository),
 * then by the delete switch, before the tag is read.
 */
export const deleteDockerTagHandler = Effect.fn('dockerImages.deleteDockerTagHandler')(function* (
  input: unknown,
) {
  const data = yield* decodeInput(DeleteTagSchema)(input);
  const user = yield* (yield* CurrentUser).required;
  yield* (yield* DockerGrants).assertCanPushOrDelete(user, data.repository);
  yield* ensureDockerDeleteEnabled;
  // One statement, so the audit row names the digest the tag pointed at when it was deleted.
  const [tag] = yield* db('dockerTags.delete', (client) =>
    Sql.rows(
      { manifestDigest: dockerTags.fields.manifestDigest },
      client`DELETE FROM "docker_tags"
WHERE (("docker_tags"."repository_name" = ${data.repository}) AND ("docker_tags"."tag" = ${data.tag}))
RETURNING "manifest_digest" AS "manifestDigest"`,
    ),
  );
  if (tag === undefined) {
    return yield* new WebError({ reason: 'not_found', message: 'Docker tag not found' });
  }

  const auditId = yield* (yield* Ids).uuid;
  yield* db(
    'auditLogs.insertTagDelete',
    (client) =>
      client`INSERT INTO "audit_logs" ${client.insert({
        id: auditId,
        eventType: 'docker.tag.delete',
        actorType: 'user',
        actorUserId: user.id,
        actorLabel: user.email,
        targetType: 'docker_tag',
        targetId: `${data.repository}:${data.tag}`,
        artifactKind: 'docker_image',
        artifactName: data.repository,
        artifactReference: data.tag,
        payloadJson: JSON.stringify({
          repository: data.repository,
          tag: data.tag,
          digest: tag.manifestDigest,
        }),
      })}`,
  );
  return undefined;
});

/**
 * Soft-deletes a Docker manifest digest and removes all tags pointing at it.
 *
 * Guarded by the repository access check (administrators and any grant covering the repository),
 * then by the delete switch, before the manifest is read. A manifest that a live index names is
 * refused, as the registry does: pulls of that platform would fail.
 */
export const deleteDockerManifestHandler = Effect.fn('dockerImages.deleteDockerManifestHandler')(
  function* (input: unknown) {
    const data = yield* decodeInput(DeleteManifestSchema)(input);
    const user = yield* (yield* CurrentUser).required;
    yield* (yield* DockerGrants).assertCanPushOrDelete(user, data.repository);
    yield* ensureDockerDeleteEnabled;
    const deletedAt = yield* nowSeconds;
    // The update refuses a manifest a live index names, and the tags go only with the manifest.
    const [deleted] = yield* db('dockerManifests.softDelete', (client) =>
      Sql.batch(client, [
        Sql.rows(
          { digest: dockerManifests.fields.digest },
          client`UPDATE "docker_manifests" SET "deleted_at" = ${deletedAt}
WHERE "docker_manifests"."repository_name" = ${data.repository} AND "docker_manifests"."digest" = ${data.digest}
  AND "docker_manifests"."deleted_at" IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM "docker_manifest_descriptors" d
    INNER JOIN "docker_manifests" parent
      ON parent."repository_name" = d."repository_name" AND parent."digest" = d."manifest_digest"
    WHERE d."repository_name" = ${data.repository} AND d."target_digest" = ${data.digest}
      AND d."target_kind" = 'manifest' AND d."purpose" <> 'subject' AND parent."deleted_at" IS NULL
  )
RETURNING "digest"`,
        ),
        client`DELETE FROM "docker_tags"
WHERE "docker_tags"."repository_name" = ${data.repository} AND "docker_tags"."manifest_digest" = ${data.digest}
  AND EXISTS (
    SELECT 1 FROM "docker_manifests"
    WHERE "docker_manifests"."repository_name" = ${data.repository}
      AND "docker_manifests"."digest" = ${data.digest} AND "docker_manifests"."deleted_at" IS NOT NULL
  )`,
      ]),
    );
    if (!Array.isArray(deleted) || deleted.length === 0) {
      return yield* manifestNotDeleted(data.repository, data.digest);
    }

    const auditId = yield* (yield* Ids).uuid;
    yield* db(
      'auditLogs.insertManifestDelete',
      (client) =>
        client`INSERT INTO "audit_logs" ${client.insert({
          id: auditId,
          eventType: 'docker.manifest.delete',
          actorType: 'user',
          actorUserId: user.id,
          actorLabel: user.email,
          targetType: 'docker_manifest',
          targetId: `${data.repository}@${data.digest}`,
          artifactKind: 'docker_image',
          artifactName: data.repository,
          artifactReference: data.digest,
          payloadJson: JSON.stringify({ repository: data.repository, digest: data.digest }),
        })}`,
    );
    return undefined;
  },
);

/**
 * Explains why a manifest delete changed nothing: a live index still names the manifest, or the
 * manifest is not live.
 */
const manifestNotDeleted = Effect.fnUntraced(function* (repository: string, digest: string) {
  const live = yield* db('dockerManifests.findLive', (client) =>
    Sql.first(
      { digest: dockerManifests.fields.digest },
      client`SELECT "docker_manifests"."digest"
FROM "docker_manifests"
WHERE (("docker_manifests"."repository_name" = ${repository}) AND ("docker_manifests"."digest" = ${digest}) AND ("docker_manifests"."deleted_at" IS NULL)) LIMIT ${1}`,
    ),
  );
  return yield* live === undefined
    ? new WebError({ reason: 'not_found', message: 'Docker manifest not found' })
    : new WebError({ reason: 'conflict', message: DOCKER_MANIFEST_REFERENCED_MESSAGE });
});

/**
 * Sets whether a Docker repository can be pulled anonymously.
 *
 * Making a repository public is administrator-only; administrators, owners, and maintainers may
 * make it private. The check runs before the repository is touched.
 */
export const setDockerRepositoryVisibilityHandler = Effect.fn(
  'dockerImages.setDockerRepositoryVisibilityHandler',
)(function* (input: unknown) {
  const data = yield* decodeInput(VisibilitySchema)(input);
  const user = yield* (yield* CurrentUser).required;
  if (data.visibility === 'public') {
    // Anonymous pulls expose the repository, so only administrators may open it up.
    yield* requireAdminRole(user);
  } else {
    yield* (yield* DockerGrants).assertCanPushOrDelete(user, data.repository);
  }

  const updatedAt = yield* nowSeconds;
  const updated = yield* db('dockerRepositories.setVisibility', (client) =>
    Sql.rows(
      { name: dockerRepositories.fields.name },
      client`UPDATE "docker_repositories" SET "visibility" = ${data.visibility}, "updated_at" = ${updatedAt}
WHERE "docker_repositories"."name" = ${data.repository}
RETURNING "name"`,
    ),
  );
  if (updated.length === 0) {
    return yield* new WebError({ reason: 'not_found', message: 'Docker repository not found' });
  }

  const auditId = yield* (yield* Ids).uuid;
  yield* db(
    'auditLogs.insertVisibilityChange',
    (client) =>
      client`INSERT INTO "audit_logs" ${client.insert({
        id: auditId,
        eventType: 'docker.repository.visibility.changed',
        actorType: 'user',
        actorUserId: user.id,
        actorLabel: user.email,
        targetType: 'docker_repository',
        targetId: data.repository,
        artifactKind: 'docker_image',
        artifactName: data.repository,
        payloadJson: JSON.stringify({ repository: data.repository, visibility: data.visibility }),
      })}`,
  );
  return undefined;
});

/**
 * Fails with the disabled message unless the registry accepts deletes.
 */
const ensureDockerDeleteEnabled = Effect.gen(function* () {
  if (!(yield* WebConfig).dockerDeleteEnabled) {
    return yield* new WebError({ reason: 'forbidden', message: DOCKER_DELETE_DISABLED_MESSAGE });
  }

  return undefined;
});

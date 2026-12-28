import { db } from '@/server/runtime/db.server.ts';
import { dockerManifests, dockerPushAttempts, dockerRepositories, dockerTags } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Schema } from 'effect';

/**
 * Default number of tags shown per page on the repository detail page.
 */
const DETAIL_TAG_LIMIT = 100;

/**
 * Default number of manifests shown per page on the repository detail page.
 */
const DETAIL_MANIFEST_LIMIT = 100;

/**
 * Largest tag or manifest page a caller may request on the repository detail page.
 */
export const DETAIL_MAX_LIMIT = 500;

/**
 * Push attempts shown on the repository detail page.
 */
const DETAIL_PUSH_ATTEMPT_LIMIT = 20;

/**
 * Detail queries that may run at the same time.
 */
const DETAIL_QUERY_CONCURRENCY = 3;

/**
 * Active tab on the Docker repository detail page.
 */
type DockerDetailTab = 'tags' | 'manifests' | 'pushes' | 'access';

/**
 * Keyset pagination and tab selection options for {@link loadRepositoryDetailRows}.
 */
export type RepositoryDetailQueryOptions = {
  /**
   * When set, loads only the collection shown on that tab so unused tables are not queried.
   */
  readonly tab?: DockerDetailTab | undefined;

  /**
   * Keyset cursor for older tags (`updated_at DESC, tag DESC`).
   */
  readonly tagsBefore?: { readonly updatedAt: number; readonly tag: string } | undefined;

  /**
   * Maximum tags to return on this page.
   */
  readonly tagsLimit?: number | undefined;

  /**
   * Keyset cursor for older manifests (`created_at DESC, digest DESC`).
   */
  readonly manifestsBefore?: { readonly createdAt: number; readonly digest: string } | undefined;

  /**
   * Maximum manifests to return on this page.
   */
  readonly manifestsLimit?: number | undefined;
};

/**
 * Lists one keyset-paginated page of tags for a Docker repository, fetching one sentinel row.
 */
function listRepositoryTags(
  repository: string,
  before: { readonly updatedAt: number; readonly tag: string } | undefined,
  limit: number,
) {
  return db('dockerTags.listForRepository', (client) =>
    Sql.rows(
      {
        tag: dockerTags.fields.tag,
        digest: dockerTags.fields.manifestDigest,
        updatedAt: dockerTags.fields.updatedAt,
      },
      client`SELECT "docker_tags"."tag", "docker_tags"."manifest_digest" AS "digest", "docker_tags"."updated_at" AS "updatedAt"
FROM "docker_tags"
WHERE ${Sql.and(
        sql`"docker_tags"."repository_name" = ${repository}`,
        before === undefined
          ? undefined
          : Sql.or(
              sql`"docker_tags"."updated_at" < ${before.updatedAt}`,
              Sql.and(
                sql`"docker_tags"."updated_at" = ${before.updatedAt}`,
                sql`"docker_tags"."tag" < ${before.tag}`,
              ),
            ),
      )}
ORDER BY "docker_tags"."updated_at" DESC, "docker_tags"."tag" DESC LIMIT ${limit + 1}`,
    ),
  );
}

/**
 * Lists one keyset-paginated page of manifests for a Docker repository, fetching one sentinel row.
 */
function listRepositoryManifests(
  repository: string,
  before: { readonly createdAt: number; readonly digest: string } | undefined,
  limit: number,
) {
  return db('dockerManifests.listForRepository', (client) =>
    Sql.rows(
      {
        digest: dockerManifests.fields.digest,
        mediaType: dockerManifests.fields.mediaType,
        size: dockerManifests.fields.size,
        createdAt: dockerManifests.fields.createdAt,
        deletedAt: dockerManifests.fields.deletedAt,
      },
      client`SELECT "docker_manifests"."digest",
  "docker_manifests"."media_type" AS "mediaType",
  "docker_manifests"."size",
  "docker_manifests"."created_at" AS "createdAt",
  "docker_manifests"."deleted_at" AS "deletedAt"
FROM "docker_manifests"
WHERE ${Sql.and(
        sql`"docker_manifests"."repository_name" = ${repository}`,
        before === undefined
          ? undefined
          : Sql.or(
              sql`"docker_manifests"."created_at" < ${before.createdAt}`,
              Sql.and(
                sql`"docker_manifests"."created_at" = ${before.createdAt}`,
                sql`"docker_manifests"."digest" < ${before.digest}`,
              ),
            ),
      )}
ORDER BY "docker_manifests"."created_at" DESC, "docker_manifests"."digest" DESC LIMIT ${limit + 1}`,
    ),
  );
}

/**
 * Lists the most recent push attempts for a Docker repository.
 */
function listRepositoryPushAttempts(repository: string) {
  return db('dockerPushAttempts.listRecent', (client) =>
    Sql.rows(
      {
        id: dockerPushAttempts.fields.id,
        reference: dockerPushAttempts.fields.reference,
        status: dockerPushAttempts.fields.status,
        startedAt: dockerPushAttempts.fields.startedAt,
        finishedAt: dockerPushAttempts.fields.finishedAt,
      },
      client`SELECT "docker_push_attempts"."id",
  "docker_push_attempts"."reference",
  "docker_push_attempts"."status",
  "docker_push_attempts"."started_at" AS "startedAt",
  "docker_push_attempts"."finished_at" AS "finishedAt"
FROM "docker_push_attempts"
WHERE "docker_push_attempts"."repository_name" = ${repository}
ORDER BY "docker_push_attempts"."started_at" DESC LIMIT ${DETAIL_PUSH_ATTEMPT_LIMIT}`,
    ),
  );
}

/**
 * Loads bounded, keyset-paginated tags, manifests, and recent push attempts for the repository
 * detail page, skipping collections unused by the selected tab.
 */
export const loadRepositoryDetailRows = Effect.fnUntraced(function* (
  repository: string,
  options: RepositoryDetailQueryOptions = {},
) {
  const { tab, tagsBefore, manifestsBefore } = options;
  const tagsLimit = options.tagsLimit ?? DETAIL_TAG_LIMIT;
  const manifestsLimit = options.manifestsLimit ?? DETAIL_MANIFEST_LIMIT;
  const loadTags = tab === undefined || tab === 'tags';
  const loadManifests = tab === undefined || tab === 'manifests';
  const loadPushes = tab === undefined || tab === 'pushes';
  const [fetchedTags, fetchedManifests, pushAttempts] = yield* Effect.all(
    [
      loadTags ? listRepositoryTags(repository, tagsBefore, tagsLimit) : Effect.succeed([]),
      loadManifests
        ? listRepositoryManifests(repository, manifestsBefore, manifestsLimit)
        : Effect.succeed([]),
      loadPushes ? listRepositoryPushAttempts(repository) : Effect.succeed([]),
    ],
    { concurrency: DETAIL_QUERY_CONCURRENCY },
  );
  return {
    tags: fetchedTags.slice(0, tagsLimit),
    tagsHasMore: fetchedTags.length > tagsLimit,
    manifests: fetchedManifests.slice(0, manifestsLimit),
    manifestsHasMore: fetchedManifests.length > manifestsLimit,
    pushAttempts,
  };
});

/**
 * Keep correlated lookups on the repository key. Aggregating each table separately avoids
 * multiplying blob sizes by the number of tags or manifests in a repository.
 */
const repositoryKey = sql`repository_name = "docker_repositories"."name"`;

/**
 * The inventory and detail page use the same snapshot. The database returns one row per repository,
 * regardless of how many tags, attempts or shared blobs it has.
 */

/**
 * Fetch a stable, bounded inventory with one D1 round trip.
 */
export function repositoryInventory(
  {
    search,
    after,
    updatedAt,
  }: { search?: string; after?: string | undefined; updatedAt?: number | undefined },
  limit: number,
) {
  return db('dockerRepositories.listRecent', (client) =>
    Sql.rows(
      {
        name: dockerRepositories.fields.name,
        namespace: dockerRepositories.fields.namespace,
        description: dockerRepositories.fields.description,
        visibility: dockerRepositories.fields.visibility,
        updatedAt: dockerRepositories.fields.updatedAt,
        tagCount: Schema.Number,
        manifestCount: Schema.Number,
        blobCount: Schema.Number,
        storageBytes: Schema.Number,
        lastPulledAt: Schema.NullOr(Schema.Number),
        lastPushedAt: Schema.NullOr(Schema.Number),
      },
      client`SELECT "docker_repositories"."name",
  "docker_repositories"."namespace",
  "docker_repositories"."description",
  "docker_repositories"."visibility",
  "docker_repositories"."updated_at" AS "updatedAt",
  (select count(*) from "docker_tags" where ${repositoryKey}) AS "tagCount",
  (select count(*) from "docker_manifests" where ${repositoryKey} and deleted_at is null) AS "manifestCount",
  (select count(*) from "docker_repository_blobs" where ${repositoryKey}) AS "blobCount",
  (select coalesce(sum(size),0) from "docker_repository_blobs"
 inner join "docker_blobs" on digest = blob_digest where ${repositoryKey}) AS "storageBytes",
  (select max(last_pulled_at) from "docker_manifests" where ${repositoryKey} and deleted_at is null) AS "lastPulledAt",
  (select max(stamp) from (
 select max(started_at) as stamp from "docker_push_attempts" where ${repositoryKey}
 union all select max(finished_at) from "docker_push_attempts" where ${repositoryKey}
 union all select max(created_at) from "docker_manifests" where ${repositoryKey} and deleted_at is null
 )) AS "lastPushedAt"
FROM "docker_repositories"
WHERE ${Sql.and(
        search ? sql`instr(lower("docker_repositories"."name"), lower(${search})) > 0` : undefined,
        after && updatedAt !== undefined
          ? Sql.or(
              sql`"docker_repositories"."updated_at" < ${updatedAt}`,
              Sql.and(
                sql`"docker_repositories"."updated_at" = ${updatedAt}`,
                sql`"docker_repositories"."name" < ${after}`,
              ),
            )
          : undefined,
      )}
ORDER BY "docker_repositories"."updated_at" DESC, "docker_repositories"."name" DESC LIMIT ${limit}`,
    ),
  );
}

/**
 * A shared blob counts towards each repository that links to it but only once in the dashboard
 * storage total. Include all repositories, even beyond the inventory window.
 */
export const repositoryTotals = db('dockerRepositories.totals', (client) =>
  Sql.first(
    {
      repositories: Schema.Number,
      tags: Schema.Number,
      storageBytes: Schema.Number,
    },
    client`SELECT count(*) AS "repositories", (select count(*) from "docker_tags") AS "tags", (select coalesce(sum(size),0) from "docker_blobs") AS "storageBytes"
FROM "docker_repositories"`,
  ),
);

/**
 * Summarizes one repository or returns null when it does not exist.
 */
export const summarizeRepository = Effect.fnUntraced(function* (repositoryName: string) {
  const row = yield* db('dockerRepositories.findByName', (client) =>
    Sql.first(
      {
        name: dockerRepositories.fields.name,
        namespace: dockerRepositories.fields.namespace,
        description: dockerRepositories.fields.description,
        visibility: dockerRepositories.fields.visibility,
        updatedAt: dockerRepositories.fields.updatedAt,
        tagCount: Schema.Number,
        manifestCount: Schema.Number,
        blobCount: Schema.Number,
        storageBytes: Schema.Number,
        lastPulledAt: Schema.NullOr(Schema.Number),
        lastPushedAt: Schema.NullOr(Schema.Number),
      },
      client`SELECT "docker_repositories"."name",
  "docker_repositories"."namespace",
  "docker_repositories"."description",
  "docker_repositories"."visibility",
  "docker_repositories"."updated_at" AS "updatedAt",
  (select count(*) from "docker_tags" where ${repositoryKey}) AS "tagCount",
  (select count(*) from "docker_manifests" where ${repositoryKey} and deleted_at is null) AS "manifestCount",
  (select count(*) from "docker_repository_blobs" where ${repositoryKey}) AS "blobCount",
  (select coalesce(sum(size),0) from "docker_repository_blobs"
 inner join "docker_blobs" on digest = blob_digest where ${repositoryKey}) AS "storageBytes",
  (select max(last_pulled_at) from "docker_manifests" where ${repositoryKey} and deleted_at is null) AS "lastPulledAt",
  (select max(stamp) from (
 select max(started_at) as stamp from "docker_push_attempts" where ${repositoryKey}
 union all select max(finished_at) from "docker_push_attempts" where ${repositoryKey}
 union all select max(created_at) from "docker_manifests" where ${repositoryKey} and deleted_at is null
 )) AS "lastPushedAt"
FROM "docker_repositories"
WHERE "docker_repositories"."name" = ${repositoryName} LIMIT ${1}`,
    ),
  );
  return row ?? null;
});

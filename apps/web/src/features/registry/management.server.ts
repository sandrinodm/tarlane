import { db } from '@/server/runtime/db.server.ts';
import {
  distTags,
  organizations,
  packages,
  packageVersions,
  publishAttempts,
  tokens,
  tokenScopes,
  users,
} from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Schema } from 'effect';

/**
 * Rows shown in each list of the registry management dashboard.
 */
const MANAGEMENT_LIST_LIMIT = 100;

/**
 * Largest npm token page a caller may request.
 */
const MANAGEMENT_TOKEN_MAX_PAGE_SIZE = 500;

/**
 * Validates one keyset-paginated npm management token listing request.
 */
export const ManagementTokensPageSchema = Schema.UndefinedOr(
  Schema.Struct({
    /**
     * Optional keyset pagination cursor referencing the last token seen on the previous page.
     */
    before: Schema.optional(
      Schema.Struct({
        /**
         * Creation timestamp of the cursor token in Unix seconds.
         */
        createdAt: Schema.Number.check(Schema.isInt()),

        /**
         * Unique id of the cursor token for tie-breaking equal timestamps.
         */
        id: Schema.String.check(Schema.isMinLength(1)),
      }),
    ),

    /**
     * Optional maximum number of tokens to return.
     */
    limit: Schema.optional(
      Schema.Number.check(
        Schema.isInt(),
        Schema.isBetween({ minimum: 1, maximum: MANAGEMENT_TOKEN_MAX_PAGE_SIZE }),
      ),
    ),

    /**
     * When true, excludes revoked tokens so revoked records cannot crowd out active ones.
     */
    activeOnly: Schema.optional(Schema.Boolean),

    /**
     * Optional owning user id filter.
     */
    ownerUserId: Schema.optional(Schema.Trim.check(Schema.isMinLength(1))),
  }),
);

/**
 * Options accepted by {@link listManagementTokens}.
 */
export type ManagementTokensPageOptions = typeof ManagementTokensPageSchema.Type;

/**
 * Lists admin and automation tokens one keyset page at a time, with their owners.
 */
export const listManagementTokens = Effect.fnUntraced(function* (
  options?: ManagementTokensPageOptions,
) {
  const pageSize = options?.limit ?? MANAGEMENT_LIST_LIMIT;
  const before = options?.before;
  const filters = Sql.and(
    Sql.or(sql`"npm_tokens"."kind" = ${'admin'}`, sql`"npm_tokens"."kind" = ${'automation'}`),
    before === undefined
      ? undefined
      : Sql.or(
          sql`"npm_tokens"."created_at" < ${before.createdAt}`,
          Sql.and(
            sql`"npm_tokens"."created_at" = ${before.createdAt}`,
            sql`"npm_tokens"."id" < ${before.id}`,
          ),
        ),
    options?.activeOnly ? sql`"npm_tokens"."revoked_at" IS NULL` : undefined,
    options?.ownerUserId === undefined
      ? undefined
      : sql`"npm_tokens"."owner_user_id" = ${options.ownerUserId}`,
  );
  // Fetch one extra row so callers know whether older tokens remain.
  const fetched = yield* db('tokens.listManagement', (client) =>
    Sql.rows(
      {
        id: tokens.fields.id,
        name: tokens.fields.name,
        description: tokens.fields.description,
        tokenMask: tokens.fields.tokenMask,
        ownerUserId: tokens.fields.ownerUserId,
        ownerEmail: Schema.NullOr(users.fields.email),
        ownerDisplayName: Schema.NullOr(users.fields.displayName),
        kind: tokens.fields.kind,
        readonly: tokens.fields.readonly,
        canRead: tokens.fields.canRead,
        canPublish: tokens.fields.canPublish,
        revokedAt: tokens.fields.revokedAt,
        expiresAt: tokens.fields.expiresAt,
        lastUsedAt: tokens.fields.lastUsedAt,
        createdAt: tokens.fields.createdAt,
      },
      client`SELECT "npm_tokens"."id",
  "npm_tokens"."name",
  "npm_tokens"."description",
  "npm_tokens"."token_mask" AS "tokenMask",
  "npm_tokens"."owner_user_id" AS "ownerUserId",
  "users"."email" AS "ownerEmail",
  "users"."display_name" AS "ownerDisplayName",
  "npm_tokens"."kind",
  "npm_tokens"."readonly",
  "npm_tokens"."can_read" AS "canRead",
  "npm_tokens"."can_publish" AS "canPublish",
  "npm_tokens"."revoked_at" AS "revokedAt",
  "npm_tokens"."expires_at" AS "expiresAt",
  "npm_tokens"."last_used_at" AS "lastUsedAt",
  "npm_tokens"."created_at" AS "createdAt"
FROM "npm_tokens"
LEFT JOIN "users" ON "npm_tokens"."owner_user_id" = "users"."id"
WHERE ${filters}
ORDER BY "npm_tokens"."created_at" DESC, "npm_tokens"."id" DESC LIMIT ${pageSize + 1}`,
    ),
  );
  return {
    rows: fetched.slice(0, pageSize),
    hasMore: fetched.length > pageSize,
  };
});

/**
 * Lists the most recently started publish attempts.
 */
export const listRecentPublishAttempts = db('publishAttempts.listRecent', (client) =>
  Sql.rows(
    {
      id: publishAttempts.fields.id,
      packageName: publishAttempts.fields.packageName,
      version: publishAttempts.fields.version,
      status: publishAttempts.fields.status,
      r2Key: publishAttempts.fields.r2Key,
      errorMessage: publishAttempts.fields.errorMessage,
      startedAt: publishAttempts.fields.startedAt,
      finishedAt: publishAttempts.fields.finishedAt,
    },
    client`SELECT "npm_publish_attempts"."id",
  "npm_publish_attempts"."package_name" AS "packageName",
  "npm_publish_attempts"."version",
  "npm_publish_attempts"."status",
  "npm_publish_attempts"."r2_key" AS "r2Key",
  "npm_publish_attempts"."error_message" AS "errorMessage",
  "npm_publish_attempts"."started_at" AS "startedAt",
  "npm_publish_attempts"."finished_at" AS "finishedAt"
FROM "npm_publish_attempts"
ORDER BY "npm_publish_attempts"."started_at" DESC, "npm_publish_attempts"."id" DESC LIMIT ${MANAGEMENT_LIST_LIMIT}`,
  ),
);

/**
 * Lists the most recently updated packages, with their organization when they have one.
 */
export const listManagementPackages = db('packages.listManagement', (client) =>
  Sql.rows(
    {
      name: packages.fields.name,
      visibility: packages.fields.visibility,
      latestVersion: packages.fields.latestVersion,
      metadataRev: packages.fields.metadataRev,
      repositoryJson: packages.fields.repositoryJson,
      organizationId: Schema.NullOr(organizations.fields.id),
      organizationSlug: Schema.NullOr(organizations.fields.slug),
      organizationScope: Schema.NullOr(organizations.fields.scope),
      organizationDisplayName: Schema.NullOr(organizations.fields.displayName),
      organizationStatus: Schema.NullOr(organizations.fields.status),
    },
    client`SELECT "npm_packages"."name",
  "npm_packages"."visibility",
  "npm_packages"."latest_version" AS "latestVersion",
  "npm_packages"."metadata_rev" AS "metadataRev",
  "npm_packages"."repository_json" AS "repositoryJson",
  "npm_organizations"."id" AS "organizationId",
  "npm_organizations"."slug" AS "organizationSlug",
  "npm_organizations"."scope" AS "organizationScope",
  "npm_organizations"."display_name" AS "organizationDisplayName",
  "npm_organizations"."status" AS "organizationStatus"
FROM "npm_packages"
LEFT JOIN "npm_organizations" ON "npm_packages"."organization_id" = "npm_organizations"."id"
ORDER BY "npm_packages"."updated_at" DESC, "npm_packages"."name" DESC LIMIT ${MANAGEMENT_LIST_LIMIT}`,
  ),
);

/**
 * Loads the grants of the listed tokens, one query per chunk of token ids.
 */
export function listTokenGrants(tokenIdChunks: ReadonlyArray<ReadonlyArray<string>>) {
  return Effect.forEach(
    tokenIdChunks,
    (ids) =>
      db('tokenScopes.listForManagement', (client) =>
        Sql.rows(
          {
            tokenId: tokenScopes.fields.tokenId,
            entity: tokenScopes.fields.entity,
            action: tokenScopes.fields.action,
            target: tokenScopes.fields.target,
          },
          client`SELECT "npm_token_scopes"."token_id" AS "tokenId",
  "npm_token_scopes"."entity",
  "npm_token_scopes"."action",
  "npm_token_scopes"."target"
FROM "npm_token_scopes"
WHERE "npm_token_scopes"."token_id" IN ${Sql.list(ids)}`,
        ),
      ),
    { concurrency: 1 },
  ).pipe(Effect.map((rows) => rows.flat()));
}

/**
 * Loads the dist tags of the listed packages, one query per chunk of package names.
 */
export function listDistTags(packageNameChunks: ReadonlyArray<ReadonlyArray<string>>) {
  return Effect.forEach(
    packageNameChunks,
    (names) =>
      db('distTags.listForPackages', (client) =>
        Sql.rows(
          {
            packageName: distTags.fields.packageName,
            tag: distTags.fields.tag,
            version: distTags.fields.version,
          },
          client`SELECT "npm_dist_tags"."package_name" AS "packageName", "npm_dist_tags"."tag", "npm_dist_tags"."version"
FROM "npm_dist_tags"
WHERE "npm_dist_tags"."package_name" IN ${Sql.list(names)}
ORDER BY "npm_dist_tags"."package_name", "npm_dist_tags"."tag"`,
        ),
      ),
    { concurrency: 1 },
  ).pipe(Effect.map((rows) => rows.flat()));
}

/**
 * Loads the versions of the listed packages, one query per chunk of package names.
 */
export function listPackageVersions(packageNameChunks: ReadonlyArray<ReadonlyArray<string>>) {
  return Effect.forEach(
    packageNameChunks,
    (names) =>
      db('packageVersions.listForPackages', (client) =>
        Sql.rows(
          {
            packageName: packageVersions.fields.packageName,
            version: packageVersions.fields.version,
            status: packageVersions.fields.status,
            deprecated: packageVersions.fields.deprecated,
          },
          client`SELECT "npm_package_versions"."package_name" AS "packageName",
  "npm_package_versions"."version",
  "npm_package_versions"."status",
  "npm_package_versions"."deprecated"
FROM "npm_package_versions"
WHERE "npm_package_versions"."package_name" IN ${Sql.list(names)}
ORDER BY "npm_package_versions"."package_name", "npm_package_versions"."version"`,
        ),
      ),
    { concurrency: 1 },
  ).pipe(Effect.map((rows) => rows.flat()));
}

import { prefixedId } from '@/server/ids.server.ts';
import { decodeInput } from '@/server/runtime/bridge.server.ts';
import { WebConfig } from '@/server/runtime/config.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { ResponseHeaders } from '@/server/runtime/request.server.ts';
import { nowSeconds } from '@/server/utils.server.ts';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { Effect, Option } from 'effect';

import type {
  ManagementTokenPage,
  RegistryGuideConfig,
  RegistryManagementSnapshot,
  Token,
} from './model.ts';

import { AUDIT_PAGE_SIZE, AuditEventsPageSchema, loadAuditEvents } from './audit.server.ts';
import { UpdatePassthroughSettingsSchema } from './inputs.server.ts';
import {
  listDistTags,
  listManagementPackages,
  listManagementTokens,
  listPackageVersions,
  listRecentPublishAttempts,
  listTokenGrants,
  ManagementTokensPageSchema,
} from './management.server.ts';
import {
  groupByPackageName,
  loadNpmPassthroughConfig,
  loadStoredUpstreamUrls,
} from './queries.server.ts';
import { redactUpstreamUrl, sourceRepositoryFromPackageMetadata } from './redaction.server.ts';
import { normalizeUpstreamUrls, resolveUpstreamCredentials } from './upstreams.server.ts';

/**
 * Upstream rows per insert statement: ten bound columns per row within D1's 100 parameter limit.
 * All chunks stay in the one batch with the audit row.
 */
const UPSTREAM_ROWS_PER_INSERT = Sql.rowsPerStatement(10);

/**
 * Cache header for responses that carry per-user registry data.
 */
const PRIVATE_NO_STORE_CACHE_CONTROL = 'private, no-store';

/**
 * Matches the trailing slashes a registry URL may end with.
 */
const TRAILING_SLASHES_PATTERN = /\/+$/u;

/**
 * Management dashboard queries that may run at the same time.
 */
const MANAGEMENT_QUERY_CONCURRENCY = 4;

/**
 * Loads npm registry setup guide configuration for the current user.
 *
 * Guarded by the signed-in user check, which runs before the response header is set or any query
 * runs. Upstream URLs come without user information, and members see only their origin (see
 * `loadNpmPassthroughConfig`).
 */
export const getRegistryGuideConfigHandler = Effect.fn('npmRegistry.getRegistryGuideConfigHandler')(
  function* () {
    const viewer = yield* (yield* CurrentUser).required;
    yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE_CACHE_CONTROL);
    const config = yield* WebConfig;
    const registryUrl = Option.getOrElse(
      Option.map(config.npmRegistryPublicUrl, (url) => url.replace(TRAILING_SLASHES_PATTERN, '')),
      () => '',
    );
    return {
      registryUrl,
      passthrough: yield* loadNpmPassthroughConfig({ isAdmin: viewer.role === 'admin' }),
      isRegistryUrlConfigured: registryUrl.length > 0,
    } satisfies RegistryGuideConfig;
  },
);

/**
 * Updates dashboard-managed npm passthrough settings.
 *
 * Order: the input is decoded and every upstream URL normalized (a rejected URL fails here, as the
 * validator did), then the administrator check, and only then the one D1 batch that replaces the
 * settings, the upstream list and writes the audit row. The URLs are stored after normalization
 * with their `user:pass@` part, because the registry proxies with it, and are never fetched by this
 * app. The browser only sees them redacted, so a submitted `https://***@host/` keeps the stored
 * credentials of that upstream, a URL with its own credentials replaces them and one without
 * removes them. The audit row stores the redacted URL and what happened to the credentials.
 */
export const updateNpmPassthroughSettingsHandler = Effect.fn(
  'npmRegistry.updateNpmPassthroughSettingsHandler',
)(function* (input: unknown) {
  const decoded = yield* decodeInput(UpdatePassthroughSettingsSchema)(input);
  const normalized = yield* normalizeUpstreamUrls(decoded.upstreams);
  const user = yield* (yield* CurrentUser).admin;
  const stored = yield* loadStoredUpstreamUrls();
  const data = { ...decoded, upstreams: yield* resolveUpstreamCredentials(normalized, stored) };
  const now = yield* nowSeconds;
  const upstreams = data.upstreams.map((upstream) => ({
    ...upstream,
    id: upstream.id.toLowerCase(),
  }));
  const eventId = yield* prefixedId('evt');
  const upstreamRows = upstreams.map((upstream) => ({
    id: upstream.id,
    name: upstream.name,
    url: upstream.url,
    enabled: upstream.enabled ? 1 : 0,
    sortOrder: upstream.sortOrder,
    requestTimeoutMs: upstream.requestTimeoutMs,
    onError: upstream.onError,
    scopesJson: JSON.stringify([...new Set(upstream.scopes)]),
    createdAt: now,
    updatedAt: now,
  }));
  const auditPayload = {
    enabled: data.enabled,
    minReleaseAgeSeconds: data.minReleaseAgeSeconds,
    upstreams: upstreams.map((upstream) => {
      const redacted = redactUpstreamUrl(upstream.url);
      return {
        id: upstream.id,
        name: upstream.name,
        url: redacted.url,
        hasCredentials: redacted.hasCredentials,
        credentials: upstream.credentials,
        enabled: upstream.enabled,
        sortOrder: upstream.sortOrder,
        requestTimeoutMs: upstream.requestTimeoutMs,
        onError: upstream.onError,
        scopes: upstream.scopes,
      };
    }),
  };

  const database = yield* Database;
  yield* database
    .query('npmPassthrough.updateBatch', (client) =>
      Sql.batch(client, [
        client`UPDATE "npm_passthrough_settings" SET "enabled" = ${data.enabled ? 1 : 0}, "min_release_age_seconds" = ${data.minReleaseAgeSeconds}, "updated_at" = ${now}
WHERE "npm_passthrough_settings"."id" = ${'default'}`,
        client`DELETE FROM "npm_upstream_registries"`,
        ...Sql.chunk(upstreamRows, UPSTREAM_ROWS_PER_INSERT).map(
          (rows) =>
            client`INSERT INTO "npm_upstream_registries" ${client.insert(Sql.nonEmpty(rows))}`,
        ),
        client`INSERT INTO "audit_logs" ${client.insert({
          id: eventId,
          eventType: 'npm.passthrough.update',
          actorType: 'user',
          actorUserId: user.id,
          actorTokenId: null,
          actorLabel: user.email,
          targetType: 'registry',
          targetId: 'npm-passthrough',
          artifactKind: null,
          artifactName: null,
          artifactReference: null,
          ipAddress: null,
          userAgent: null,
          payloadJson: JSON.stringify(auditPayload),
          createdAt: now,
        })}`,
      ]),
    )
    .pipe(Effect.orDie);

  return { ok: true };
});

/**
 * Loads one page of audit events older than an optional cursor. Members see the IP address and user
 * agent only on their own events.
 */
export const getAuditEventsHandler = Effect.fn('npmRegistry.getAuditEventsHandler')(function* (
  input: unknown,
) {
  const data = yield* decodeInput(AuditEventsPageSchema)(input ?? {});
  const viewer = yield* (yield* CurrentUser).required;
  yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE_CACHE_CONTROL);

  return yield* loadAuditEvents(viewer, data);
});

/**
 * Loads one keyset-paginated page of dashboard-managed npm tokens, with optional active-only or
 * owner filtering.
 */
export const listManagementTokensHandler = Effect.fn('npmRegistry.listManagementTokensHandler')(
  function* (input?: unknown) {
    const data = yield* decodeInput(ManagementTokensPageSchema)(input);
    yield* (yield* CurrentUser).required;
    yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE_CACHE_CONTROL);
    const page = yield* listManagementTokens(data);
    const tokens = yield* hydrateManagementTokens(page.rows);
    return { tokens, hasMore: page.hasMore } satisfies ManagementTokenPage;
  },
);

/**
 * Resolves token pagination options for a management view: `overview` defaults to active tokens so
 * revoked tokens cannot crowd out upcoming expiries.
 */
const resolveTokenPageOptions = Effect.fnUntraced(function* (
  view: 'full' | 'overview' | 'releases' | 'tokens',
  tokenPageInput: unknown,
) {
  if (tokenPageInput !== undefined) {
    return yield* decodeInput(ManagementTokensPageSchema)(tokenPageInput);
  }

  return view === 'overview' ? { activeOnly: true } : undefined;
});

/**
 * Load only the requested dashboard sections. A token list or overview must not read all the
 * versions and tags of the latest hundred packages. Unrequested collections remain empty.
 */
export const getRegistryManagementHandler = Effect.fn('npmRegistry.getRegistryManagementHandler')(
  function* (view: 'full' | 'overview' | 'releases' | 'tokens' = 'full', tokenPageInput?: unknown) {
    const tokenOptions = yield* resolveTokenPageOptions(view, tokenPageInput);
    const viewer = yield* (yield* CurrentUser).required;
    yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE_CACHE_CONTROL);
    const [tokenPage, eventPage, attemptRows, packageRows] = yield* Effect.all(
      [
        view === 'releases'
          ? Effect.succeed({ rows: [], hasMore: false })
          : listManagementTokens(tokenOptions),
        view === 'full' || view === 'overview'
          ? loadAuditEvents(viewer, { limit: AUDIT_PAGE_SIZE })
          : Effect.succeed({ events: [], hasMore: false }),
        view === 'tokens' ? Effect.succeed([]) : listRecentPublishAttempts,
        view === 'full' ? listManagementPackages : Effect.succeed([]),
      ],
      { concurrency: MANAGEMENT_QUERY_CONCURRENCY },
    );
    const tokens = yield* hydrateManagementTokens(tokenPage.rows);
    const packageNames = packageRows.map((row) => row.name);
    const packageNameChunks = Sql.chunk(packageNames, Sql.D1_MAX_PARAMETERS);
    const tagRows = yield* listDistTags(packageNameChunks);
    const versionRows = yield* listPackageVersions(packageNameChunks);
    const tagsByPackage = groupByPackageName(tagRows);
    const versionsByPackage = groupByPackageName(versionRows);

    return {
      tokens,
      tokensHasMore: tokenPage.hasMore,
      auditEvents: eventPage.events,
      auditHasMore: eventPage.hasMore,
      publishAttempts: attemptRows,
      packageOperations: packageRows.map((row) => ({
        name: row.name,
        visibility: row.visibility,
        latestVersion: row.latestVersion,
        metadataRev: row.metadataRev,
        sourceRepository: sourceRepositoryFromPackageMetadata(row.repositoryJson),
        organization:
          row.organizationId === null
            ? null
            : {
                id: row.organizationId,
                slug: row.organizationSlug ?? '',
                scope: row.organizationScope ?? '',
                displayName: row.organizationDisplayName ?? '',
                status: row.organizationStatus ?? 'active',
              },
        distTags: Object.fromEntries(
          (tagsByPackage.get(row.name) ?? []).map((tag) => [tag.tag, tag.version]),
        ),
        versions: (versionsByPackage.get(row.name) ?? []).map((version) => ({
          version: version.version,
          status: version.status,
          deprecated: version.deprecated,
        })),
      })),
    } satisfies RegistryManagementSnapshot;
  },
);

/**
 * Hydrates a page of raw management token rows with their scope grants.
 */
const hydrateManagementTokens = Effect.fnUntraced(function* (
  tokenRows: Effect.Success<ReturnType<typeof listManagementTokens>>['rows'],
) {
  const tokenIds = tokenRows.map((row) => row.id);
  const grantRows = yield* listTokenGrants(Sql.chunk(tokenIds, Sql.D1_MAX_PARAMETERS));
  return yield* Effect.forEach(
    tokenRows,
    (row) =>
      row.ownerUserId === null
        ? Effect.die(new Error(`Token ${row.id} is missing an owner user`))
        : Effect.succeed({
            id: row.id,
            name: row.name,
            description: row.description,
            mask: row.tokenMask,
            ownerUserId: row.ownerUserId,
            ownerEmail: row.ownerEmail,
            ownerDisplayName: row.ownerDisplayName,
            kind: row.kind,
            readonly: row.readonly === 1,
            canRead: row.canRead === 1,
            canPublish: row.canPublish === 1,
            revokedAt: row.revokedAt,
            expiresAt: row.expiresAt,
            lastUsedAt: row.lastUsedAt,
            grants: grantRows
              .filter((grant) => grant.tokenId === row.id)
              .map((grant) => `${grant.entity}:${grant.action}:${grant.target}`),
            createdAt: row.createdAt,
          } satisfies Token),
    { concurrency: 1 },
  );
});

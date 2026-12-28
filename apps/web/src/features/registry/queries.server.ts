import { db } from '@/server/runtime/db.server.ts';
import { npmPassthroughSettings, npmUpstreamRegistries } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { Effect } from 'effect';

import type { NpmPassthroughConfig } from './model.ts';

import { hideUrlPath, parseScopeList, redactUpstreamUrl } from './redaction.server.ts';

/**
 * Loads the stored upstream URLs, credentials included, keyed by id. Only the settings update reads
 * them; they never leave the server.
 */
export const loadStoredUpstreamUrls = Effect.fnUntraced(function* () {
  const rows = yield* db('npmUpstreamRegistries.listUrls', (client) =>
    Sql.rows(
      { id: npmUpstreamRegistries.fields.id, url: npmUpstreamRegistries.fields.url },
      client`SELECT "npm_upstream_registries"."id", "npm_upstream_registries"."url"
FROM "npm_upstream_registries"`,
    ),
  );
  return new Map(rows.map((row) => [row.id.toLowerCase(), row.url] as const));
});

/**
 * Groups package-scoped snapshot rows by their package name.
 */
export function groupByPackageName<Row extends { packageName: string }>(
  rows: Array<Row>,
): Map<string, Array<Row>> {
  const grouped = new Map<string, Array<Row>>();

  for (const row of rows) {
    const packageRows = grouped.get(row.packageName) ?? [];
    packageRows.push(row);
    grouped.set(row.packageName, packageRows);
  }

  return grouped;
}

/**
 * Loads dashboard-configurable passthrough settings from D1.
 *
 * Upstream URLs never carry their user information. Administrators see the full path, which they
 * edit; members only see the origin (`hideUrlPath`), because some registries keep an access token
 * in the path.
 */
export const loadNpmPassthroughConfig = Effect.fnUntraced(function* (viewer: {
  readonly isAdmin: boolean;
}) {
  const [setting, upstreamRows] = yield* Effect.all(
    [findPassthroughSetting(), listUpstreamRegistryRows()],
    { concurrency: 2 },
  );
  return {
    enabled: setting?.enabled === 1,
    minReleaseAgeSeconds: setting?.minReleaseAgeSeconds ?? 0,
    upstreams: upstreamRows.map((row) => {
      const redacted = redactUpstreamUrl(row.url);
      return {
        id: row.id,
        name: row.name,
        url: viewer.isAdmin ? redacted.url : hideUrlPath(redacted.url),
        hasCredentials: redacted.hasCredentials,
        enabled: row.enabled === 1,
        sortOrder: row.sortOrder,
        requestTimeoutMs: row.requestTimeoutMs,
        onError: row.onError,
        scopes: parseScopeList(row.scopesJson),
      };
    }),
  } satisfies NpmPassthroughConfig;
});

/**
 * Reads the single passthrough settings row.
 */
function findPassthroughSetting() {
  return db('npmPassthroughSettings.find', (client) =>
    Sql.first(
      {
        enabled: npmPassthroughSettings.fields.enabled,
        minReleaseAgeSeconds: npmPassthroughSettings.fields.minReleaseAgeSeconds,
      },
      client`SELECT "npm_passthrough_settings"."enabled", "npm_passthrough_settings"."min_release_age_seconds" AS "minReleaseAgeSeconds"
FROM "npm_passthrough_settings"
WHERE "npm_passthrough_settings"."id" = ${'default'} LIMIT ${1}`,
    ),
  );
}

/**
 * Reads every upstream registry row, in the order they are tried.
 */
function listUpstreamRegistryRows() {
  return db('npmUpstreamRegistries.list', (client) =>
    Sql.rows(
      {
        id: npmUpstreamRegistries.fields.id,
        name: npmUpstreamRegistries.fields.name,
        url: npmUpstreamRegistries.fields.url,
        enabled: npmUpstreamRegistries.fields.enabled,
        sortOrder: npmUpstreamRegistries.fields.sortOrder,
        requestTimeoutMs: npmUpstreamRegistries.fields.requestTimeoutMs,
        onError: npmUpstreamRegistries.fields.onError,
        scopesJson: npmUpstreamRegistries.fields.scopesJson,
      },
      client`SELECT "npm_upstream_registries"."id",
  "npm_upstream_registries"."name",
  "npm_upstream_registries"."url",
  "npm_upstream_registries"."enabled",
  "npm_upstream_registries"."sort_order" AS "sortOrder",
  "npm_upstream_registries"."request_timeout_ms" AS "requestTimeoutMs",
  "npm_upstream_registries"."on_error" AS "onError",
  "npm_upstream_registries"."scopes_json" AS "scopesJson"
FROM "npm_upstream_registries"
ORDER BY "npm_upstream_registries"."sort_order" ASC, "npm_upstream_registries"."id" ASC`,
    ),
  );
}

import {
  npmPassthroughSettings,
  npmUpstreamRegistries,
  organizations,
  packages,
} from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { Effect, Option, Schema } from 'effect';

/**
 * Normalized upstream registry read from D1.
 */
export type UpstreamRegistry = {
  /**
   * Stable registry identifier used in rewritten tarball URLs.
   */
  id: string;

  /**
   * Operator-facing registry label.
   */
  name: string;

  /**
   * Upstream registry base URL with a trailing slash.
   */
  url: string;

  /**
   * Per-request timeout for metadata and tarball reads.
   */
  requestTimeoutMs: number;

  /**
   * Fallback behavior for operational upstream errors.
   */
  onError: 'stop' | 'continue';

  /**
   * Scopes (`@acme`) this upstream serves; empty means any package.
   */
  scopes: Array<string>;
};

/**
 * Registry passthrough configuration loaded from D1.
 */
export type NpmPassthroughConfig = {
  /**
   * Global passthrough switch.
   */
  enabled: boolean;

  /**
   * Minimum package release age required before passthrough installs.
   */
  minReleaseAgeSeconds: number;

  /**
   * Enabled upstream registries in fallback order.
   */
  upstreams: Array<UpstreamRegistry>;

  /**
   * Scopes reserved for dedicated routing, including when their upstream is disabled.
   */
  dedicatedScopes: ReadonlySet<string>;
};

/**
 * Loads passthrough settings and enabled upstream registries in sort order.
 */
export const getNpmPassthroughConfig = Effect.gen(function* () {
  const database = yield* Database;
  const [settings, upstreams] = yield* database.query('passthrough.config', (db) =>
    Sql.batch(db, [
      Sql.rows(
        {
          enabled: npmPassthroughSettings.fields.enabled,
          minReleaseAgeSeconds: npmPassthroughSettings.fields.minReleaseAgeSeconds,
        },
        db`SELECT "npm_passthrough_settings"."enabled", "npm_passthrough_settings"."min_release_age_seconds" AS "minReleaseAgeSeconds"
FROM "npm_passthrough_settings"
WHERE "npm_passthrough_settings"."id" = ${'default'} LIMIT ${1}`,
      ),
      Sql.rows(
        {
          id: npmUpstreamRegistries.fields.id,
          name: npmUpstreamRegistries.fields.name,
          enabled: npmUpstreamRegistries.fields.enabled,
          url: npmUpstreamRegistries.fields.url,
          requestTimeoutMs: npmUpstreamRegistries.fields.requestTimeoutMs,
          onError: npmUpstreamRegistries.fields.onError,
          scopesJson: npmUpstreamRegistries.fields.scopesJson,
        },
        db`SELECT "npm_upstream_registries"."id",
  "npm_upstream_registries"."name",
  "npm_upstream_registries"."enabled",
  "npm_upstream_registries"."url",
  "npm_upstream_registries"."request_timeout_ms" AS "requestTimeoutMs",
  "npm_upstream_registries"."on_error" AS "onError",
  "npm_upstream_registries"."scopes_json" AS "scopesJson"
FROM "npm_upstream_registries"
ORDER BY "npm_upstream_registries"."sort_order" ASC, "npm_upstream_registries"."id" ASC`,
      ),
    ]),
  );
  const setting = settings[0];
  const configured = upstreams.map((upstream) => ({
    id: upstream.id,
    name: upstream.name,
    enabled: upstream.enabled,
    url: upstream.url,
    requestTimeoutMs: upstream.requestTimeoutMs,
    onError: upstream.onError,
    scopes: parseScopes(upstream.scopesJson),
  }));
  return {
    enabled: setting?.enabled === 1,
    minReleaseAgeSeconds: setting?.minReleaseAgeSeconds ?? 0,
    upstreams: configured
      .filter((upstream) => upstream.enabled === 1)
      .map((upstream) => ({
        id: upstream.id,
        name: upstream.name,
        url: upstream.url,
        requestTimeoutMs: upstream.requestTimeoutMs,
        onError: upstream.onError,
        scopes: upstream.scopes,
      })),
    dedicatedScopes: new Set(configured.flatMap((upstream) => upstream.scopes)),
  } satisfies NpmPassthroughConfig;
}).pipe(Effect.withSpan('getNpmPassthroughConfig'));

/**
 * Loads the passthrough config with only the upstreams that may serve a package.
 *
 * Upstreams that list the package's scope take precedence, so `@acme` can be routed to a dedicated
 * registry; otherwise only upstreams without a scope list are used. A configured scope stays
 * reserved while its dedicated registries are disabled. Unscoped packages never go to
 * scope-restricted upstreams.
 */
export const getNpmPassthroughConfigFor = Effect.fn('getNpmPassthroughConfigFor')(function* (
  packageName: string,
) {
  const config = yield* getNpmPassthroughConfig;
  return {
    ...config,
    upstreams: upstreamsForPackage(config.upstreams, packageName, config.dedicatedScopes),
  } satisfies NpmPassthroughConfig;
});

/**
 * Picks the upstreams allowed to serve a package; see {@link getNpmPassthroughConfigFor}.
 */
export function upstreamsForPackage(
  upstreams: Array<UpstreamRegistry>,
  packageName: string,
  reservedScopes: ReadonlySet<string> = new Set(),
): Array<UpstreamRegistry> {
  const scope = packageName.startsWith('@')
    ? (packageName.split('/')[0]?.toLowerCase() ?? null)
    : null;
  const dedicated =
    scope === null ? [] : upstreams.filter((upstream) => upstream.scopes.includes(scope));
  if (dedicated.length > 0 || (scope !== null && reservedScopes.has(scope))) {
    return dedicated;
  }

  return upstreams.filter((upstream) => upstream.scopes.length === 0);
}

/**
 * A well-formed scope: `@` followed by a lowercase name.
 */
const SCOPE_PATTERN = /^@[a-z0-9][a-z0-9._~-]*$/;

/**
 * Decoder for a JSON array of unknown entries stored in `scopes_json`.
 */
const decodeJsonArray = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Json)),
);

/**
 * Parses a stored scope list, keeping only well-formed lowercase scopes.
 */
function parseScopes(json: string): Array<string> {
  const decoded = decodeJsonArray(json);
  if (Option.isNone(decoded)) {
    return [];
  }

  return decoded.value.filter(
    (scope): scope is string => typeof scope === 'string' && SCOPE_PATTERN.test(scope),
  );
}

/**
 * Checks whether a scope is owned by this registry and must never be proxied.
 *
 * A scope belongs to the registry when an organization claims it or any local package already uses
 * it. Falling through to a public registry for such a scope would let whoever registers the same
 * scope there supply packages (dependency confusion), so these names resolve locally or not at
 * all.
 */
export const isLocallyOwnedScope = Effect.fn('isLocallyOwnedScope')(function* (
  scope: string | null,
) {
  if (scope === null) {
    return false;
  }

  const database = yield* Database;
  const [organization, localPackage] = yield* Effect.all(
    [
      database.query('passthrough.organizationScope', (db) =>
        Sql.first(
          { id: organizations.fields.id },
          db`SELECT "npm_organizations"."id"
FROM "npm_organizations"
WHERE "npm_organizations"."scope" = ${scope} LIMIT ${1}`,
        ),
      ),
      database.query('passthrough.packageScope', (db) =>
        Sql.first(
          { name: packages.fields.name },
          db`SELECT "npm_packages"."name"
FROM "npm_packages"
WHERE "npm_packages"."scope" = ${scope} LIMIT ${1}`,
        ),
      ),
    ],
    { concurrency: 2 },
  );
  return organization !== undefined || localPackage !== undefined;
});

import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Singleton registry passthrough switch stored in D1.
 *
 * The row is created by migrations with passthrough disabled so deployments can keep the default
 * npmjs upstream configured without reading from it until an operator enables the feature from the
 * dashboard.
 */
export const npmPassthroughSettings = table(
  'npm_passthrough_settings',
  {
    /**
     * Singleton identifier for the registry-wide passthrough setting.
     */
    id: Schema.String,

    /**
     * Global switch for read-through npm passthrough.
     */
    enabled: Schema.Int,

    /**
     * Minimum age, in seconds, an upstream package version must have before passthrough metadata
     * and tarball reads expose it. Zero disables filtering.
     */
    minReleaseAgeSeconds: Schema.Int,

    /**
     * Unix timestamp for when the setting row was created.
     */
    createdAt: Schema.Int,

    /**
     * Unix timestamp for the latest operator change.
     */
    updatedAt: Schema.Int,
  },
  ['id', 'enabled', 'minReleaseAgeSeconds', 'createdAt', 'updatedAt'],
);

/**
 * Ordered npm registries used after local package reads miss.
 *
 * Rows are sorted by `sort_order`, then `id`, so dashboard reordering remains deterministic even
 * when two registries have the same explicit order.
 */
export const npmUpstreamRegistries = table(
  'npm_upstream_registries',
  {
    /**
     * Stable registry identifier used in rewritten tarball URLs.
     */
    id: Schema.String,

    /**
     * Operator-facing registry label.
     */
    name: Schema.String,

    /**
     * Upstream npm registry base URL, normalized with a trailing slash.
     */
    url: Schema.String,

    /**
     * Per-upstream switch for temporarily skipping a registry.
     */
    enabled: Schema.Int,

    /**
     * Numeric ordering used after the local registry misses.
     */
    sortOrder: Schema.Int,

    /**
     * Maximum time to wait for a single upstream request.
     */
    requestTimeoutMs: Schema.Int,

    /**
     * Whether operational upstream errors stop fallback or advance.
     */
    onError: Schema.Literals(['stop', 'continue']),

    /**
     * JSON array of scopes (`@acme`) this upstream serves. Empty means every package may be fetched
     * from it.
     */
    scopesJson: Schema.String,

    /**
     * Unix timestamp for when the upstream row was created.
     */
    createdAt: Schema.Int,

    /**
     * Unix timestamp for the latest operator change.
     */
    updatedAt: Schema.Int,
  },
  ['enabled', 'requestTimeoutMs', 'onError', 'scopesJson', 'createdAt', 'updatedAt'],
);

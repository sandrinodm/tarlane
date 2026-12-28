import { Effect, Schema, SchemaTransformation } from 'effect';

/**
 * Message shown when two upstream registries share an id (ignoring case).
 */
const DUPLICATE_UPSTREAM_ID_MESSAGE = 'Upstream ids must be unique';

/**
 * One upstream registry scope: trimmed, lowercased, then checked as an npm scope.
 */
const ScopeSchema = Schema.Trim.pipe(
  Schema.decodeTo(
    Schema.String.check(Schema.isPattern(/^@[a-z0-9][a-z0-9._~-]*$/)),
    SchemaTransformation.transform({
      decode: (value: string) => value.toLowerCase(),
      encode: (value: string) => value,
    }),
  ),
);

/**
 * Rejects upstream lists that repeat an id, ignoring case.
 */
const uniqueUpstreamIds = Schema.makeFilter<ReadonlyArray<{ readonly id: string }>>((upstreams) => {
  const ids = new Set<string>();
  for (const upstream of upstreams) {
    const key = upstream.id.toLowerCase();
    if (ids.has(key)) {
      return DUPLICATE_UPSTREAM_ID_MESSAGE;
    }

    ids.add(key);
  }

  return undefined;
});

/**
 * Longest release age the settings accept: 365 days, in seconds.
 */
const MAX_RELEASE_AGE_SECONDS = 365 * 24 * 60 * 60;

/**
 * Shortest request timeout an upstream registry may be given, in milliseconds.
 */
const MIN_UPSTREAM_TIMEOUT_MS = 1000;

/**
 * Longest request timeout an upstream registry may be given, in milliseconds.
 */
const MAX_UPSTREAM_TIMEOUT_MS = 60_000;

/**
 * Request schema for updating dashboard-managed passthrough config. The upstream URLs are
 * normalized afterwards by `normalizeUpstreamUrls`, so a rejected URL keeps its own message.
 */
export const UpdatePassthroughSettingsSchema = Schema.Struct({
  /**
   * Whether upstream npm passthrough proxying is enabled.
   */
  enabled: Schema.Boolean,

  /**
   * Minimum age a release must reach before passthrough serves it, in seconds.
   */
  minReleaseAgeSeconds: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 0, maximum: MAX_RELEASE_AGE_SECONDS }),
  ),

  /**
   * Ordered list of configured upstream npm registries.
   */
  upstreams: Schema.Array(
    Schema.Struct({
      /**
       * Stable identifier for the upstream registry entry.
       */
      id: Schema.Trim.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(80),
        Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/i),
      ),

      /**
       * Human-readable upstream registry label.
       */
      name: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(120)),

      /**
       * Upstream registry base URL, optionally carrying credentials or the redacted marker.
       */
      url: Schema.Trim.check(Schema.isMinLength(1)),

      /**
       * Whether this upstream registry participates in passthrough lookups.
       */
      enabled: Schema.Boolean,

      /**
       * Priority order in which upstreams are tried.
       */
      sortOrder: Schema.Number.check(
        Schema.isInt(),
        Schema.isBetween({ minimum: 0, maximum: 1_000_000 }),
      ),

      /**
       * Request timeout for this upstream in milliseconds.
       */
      requestTimeoutMs: Schema.Number.check(
        Schema.isInt(),
        Schema.isBetween({ minimum: MIN_UPSTREAM_TIMEOUT_MS, maximum: MAX_UPSTREAM_TIMEOUT_MS }),
      ),

      /**
       * Fallback behavior when this upstream fails a lookup.
       */
      onError: Schema.Literals(['stop', 'continue']),

      /**
       * Optional npm scopes routed exclusively to this upstream.
       */
      scopes: Schema.Array(ScopeSchema)
        .check(Schema.isMaxLength(50))
        .pipe(Schema.withDecodingDefaultType(Effect.succeed([] as ReadonlyArray<string>))),
    }),
  ).check(Schema.isMinLength(1), uniqueUpstreamIds),
});

import { abbreviatePackument } from '@tarlane/npm';
import { Effect, Schema } from 'effect';

import type { PackumentMode } from '../packages/metadata/index.ts';
import type { JsonRecord } from '../runtime/json.ts';
import type { NpmPassthroughConfig, UpstreamRegistry } from './config.ts';
import type { UpstreamMetadataResult } from './metadata-stale.ts';

import { RegistryConfig } from '../runtime/config.ts';
import { nowMillis } from '../runtime/time.ts';
import {
  forgetUpstreamMetadata,
  rememberUpstreamMetadata,
  signTarballPins,
  upstreamCacheIdentity,
  upstreamConditionalHeader,
  upstreamMetadataCacheRequest,
  upstreamMetadataVariant,
} from './cache.ts';
import { getNpmPassthroughConfigFor } from './config.ts';
import {
  fetchUpstreamText,
  parseJsonObject,
  UPSTREAM_METADATA_MAX_BYTES,
  UPSTREAM_VERSION_MANIFEST_MAX_BYTES,
} from './http.ts';
import { fetchFilteredUpstreamVersionMetadata } from './metadata-filtered.ts';
import {
  abbreviatedPackumentToJsonObject,
  collectRemoteTarballNames,
  rewriteManifestTarball,
  rewritePackumentTarballs,
  toNpmJsonObject,
  upstreamMetadataHeaders,
  upstreamMetadataRequestHeaders,
} from './metadata-rewrite.ts';
import { staleMetadata, staleOrUpstreamError } from './metadata-stale.ts';
import { filterPackumentByReleaseAge } from './release-age.ts';

/**
 * Content type of a full packument or a version manifest.
 */
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

/**
 * Content type of the abbreviated install packument.
 */
const ABBREVIATED_CONTENT_TYPE = 'application/vnd.npm.install-v1+json; charset=utf-8';

/**
 * Representations of one upstream document that are remembered separately.
 */
const METADATA_KINDS = ['full', 'install'] as const;

/**
 * Raised when filtering, abbreviating, or serializing an upstream metadata body fails.
 */
class UpstreamMetadataRewriteError extends Schema.TaggedError<UpstreamMetadataRewriteError>()(
  'UpstreamMetadataRewriteError',
  {
    /**
     * Underlying synchronous error thrown during normalization or encoding.
     */
    cause: Schema.Defect(),
  },
) {}

/**
 * Encodes a JSON object into a serialized JSON string without `Schema.Json`'s WeakMap pass.
 */
const encodeJsonObject = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * Options for one ordered upstream JSON metadata lookup.
 */
type UpstreamJsonInput = {
  /**
   * Package name used for signing multi-upstream tarball pins.
   */
  packageName: string;

  /**
   * Upstream path relative to the registry base URL.
   */
  path: string;

  /**
   * Rewrites tarball URLs in the upstream body through this registry.
   */
  rewrite: (
    body: JsonRecord,
    registry: UpstreamRegistry,
    pinSignatures?: ReadonlyMap<string, string>,
  ) => JsonRecord;

  /**
   * Incoming npm client request whose safe headers are forwarded.
   */
  request: Request;

  /**
   * Content type returned to the npm client.
   */
  contentType: string;

  /**
   * Vary header returned to the npm client.
   */
  vary: string;

  /**
   * Whether the body is a packument that release-age filtering applies to.
   */
  filterPackument: boolean;

  /**
   * Passthrough config already loaded by the caller.
   */
  config: NpmPassthroughConfig;

  /**
   * Whether a release-age filtered full packument must be reduced to the abbreviated form the
   * client asked for.
   */
  abbreviate: boolean;

  /**
   * Maximum response body bytes allowed from the upstream for this endpoint.
   */
  maxBytes: number;
};

/**
 * Outcome of fetching JSON metadata from one upstream registry.
 */
type SingleUpstreamOutcome =
  | { readonly kind: 'resolved'; readonly result: UpstreamMetadataResult }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'failed' };

/**
 * Whether a URL path segment is empty or a dot-segment (`.` or `..`) that would traverse out of the
 * package subpath when resolved against an upstream registry URL.
 */
function isUnsafePathSegment(segment: string): boolean {
  return segment.length === 0 || segment === '.' || segment === '..';
}

/**
 * Fetches package metadata from ordered upstreams after the local registry misses.
 */
export const fetchUpstreamPackageMetadata = Effect.fn('fetchUpstreamPackageMetadata')(function* (
  packageName: string,
  mode: PackumentMode,
  request: Request,
) {
  const config = yield* getNpmPassthroughConfigFor(packageName);
  const { publicUrl } = yield* RegistryConfig;
  return yield* fetchUpstreamJson({
    packageName,
    path: encodeURIComponent(packageName),
    rewrite: (body, registry, pinSignatures) =>
      rewritePackumentTarballs(publicUrl, body, packageName, registry.id, pinSignatures),
    request,
    contentType: mode === 'abbreviated' ? ABBREVIATED_CONTENT_TYPE : JSON_CONTENT_TYPE,
    vary: 'Accept, Authorization',
    filterPackument: true,
    abbreviate: mode === 'abbreviated',
    maxBytes: UPSTREAM_METADATA_MAX_BYTES,
    config,
  });
});

/**
 * Fetches one version manifest from ordered upstreams after local resolution misses.
 */
export const fetchUpstreamVersionMetadata = Effect.fn('fetchUpstreamVersionMetadata')(function* (
  packageName: string,
  versionOrTag: string,
  request: Request,
) {
  if (isUnsafePathSegment(versionOrTag)) {
    return null;
  }

  const config = yield* getNpmPassthroughConfigFor(packageName);
  if (!config.enabled || config.upstreams.length === 0) {
    return null;
  }

  const { publicUrl } = yield* RegistryConfig;
  if (config.minReleaseAgeSeconds > 0) {
    return yield* fetchFilteredUpstreamVersionMetadata({
      publicUrl,
      packageName,
      versionOrTag,
      request,
      config,
    });
  }

  return yield* fetchUpstreamJson({
    packageName,
    path: `${encodeURIComponent(packageName)}/${encodeURIComponent(versionOrTag)}`,
    rewrite: (body, registry, pinSignatures) =>
      rewriteManifestTarball(publicUrl, body, packageName, registry.id, undefined, pinSignatures),
    request,
    contentType: JSON_CONTENT_TYPE,
    vary: 'Authorization',
    filterPackument: false,
    abbreviate: false,
    maxBytes: UPSTREAM_VERSION_MANIFEST_MAX_BYTES,
    config,
  });
});

/**
 * Fetches JSON metadata from ordered upstreams.
 */
const fetchUpstreamJson = Effect.fnUntraced(function* (input: UpstreamJsonInput) {
  const { config } = input;
  if (!config.enabled || config.upstreams.length === 0) {
    return null;
  }

  const filterPackument = input.filterPackument && config.minReleaseAgeSeconds > 0;
  const variant = upstreamMetadataVariant(
    input.abbreviate ? 'install' : 'full',
    filterPackument ? config.minReleaseAgeSeconds : 0,
  );
  const failedUpstreams: Array<UpstreamRegistry> = [];

  for (const upstream of config.upstreams) {
    const outcome = yield* fetchJsonFromUpstream({
      input,
      upstream,
      filterPackument,
      variant,
    });
    if (outcome.kind === 'resolved') {
      return outcome.result;
    }

    if (outcome.kind === 'failed') {
      failedUpstreams.push(upstream);
      if (upstream.onError !== 'continue') {
        return yield* staleOrUpstreamError(input, failedUpstreams, variant, upstream.id);
      }
    }
  }

  return failedUpstreams.length > 0 ? yield* staleMetadata(input, failedUpstreams, variant) : null;
});

/**
 * Fetches, rewrites, and caches JSON metadata from one upstream registry.
 */
const fetchJsonFromUpstream = Effect.fnUntraced(function* (params: {
  input: UpstreamJsonInput;
  upstream: UpstreamRegistry;
  filterPackument: boolean;
  variant: string;
}) {
  const { input, upstream, filterPackument, variant } = params;
  const includeUpstreamEtag = !filterPackument;
  const identity = yield* upstreamCacheIdentity(upstream);
  const ifNoneMatch = includeUpstreamEtag
    ? upstreamConditionalHeader(input.request, identity)
    : null;
  const { response, text } = yield* fetchUpstreamText(
    upstream,
    input.path,
    upstreamMetadataRequestHeaders(input.request, {
      ifNoneMatch,
      accept: filterPackument ? 'application/json' : undefined,
    }),
    {},
    input.maxBytes,
  );
  if (response.status === 404) {
    if (identity !== null) {
      // The 404 covers the document, not the representation this client asked for.
      const policyAge = filterPackument ? input.config.minReleaseAgeSeconds : 0;
      yield* Effect.forEach(
        METADATA_KINDS,
        (kind) =>
          forgetUpstreamMetadata(
            upstreamMetadataCacheRequest(
              identity,
              upstreamMetadataVariant(kind, policyAge),
              input.path,
            ),
          ),
        { concurrency: METADATA_KINDS.length, discard: true },
      );
    }

    return { kind: 'not_found' } satisfies SingleUpstreamOutcome;
  }

  if (response.status === 304) {
    if (ifNoneMatch === null) {
      return { kind: 'failed' } satisfies SingleUpstreamOutcome;
    }

    return {
      kind: 'resolved',
      result: notModifiedMetadata(input, response, upstream.id, identity),
    } satisfies SingleUpstreamOutcome;
  }

  const body = parseJsonObject(text);
  if (body === null) {
    return { kind: 'failed' } satisfies SingleUpstreamOutcome;
  }

  const serialized = yield* rewriteAndSerializeUpstreamJson({
    input,
    body,
    upstream,
    filterPackument,
  });
  if (serialized === null) {
    return { kind: 'failed' } satisfies SingleUpstreamOutcome;
  }

  if (identity !== null) {
    yield* rememberUpstreamMetadata(
      upstreamMetadataCacheRequest(identity, variant, input.path),
      serialized,
      input.contentType,
    );
  }

  return {
    kind: 'resolved',
    result: {
      response: new Response(serialized, {
        status: 200,
        headers: upstreamMetadataHeaders(
          response.headers,
          input.contentType,
          input.vary,
          includeUpstreamEtag ? identity : null,
        ),
      }),
      upstreamId: upstream.id,
    },
  } satisfies SingleUpstreamOutcome;
});

/**
 * Applies release-age filtering, abbreviation, tarball rewriting, and JSON serialization,
 * converting any synchronous malformed-document failure into `null` so failover and stale fallback
 * still run.
 */
const rewriteAndSerializeUpstreamJson = Effect.fnUntraced(function* (params: {
  input: UpstreamJsonInput;
  body: JsonRecord;
  upstream: UpstreamRegistry;
  filterPackument: boolean;
}) {
  const { input, body, upstream, filterPackument } = params;
  const nowMs = input.filterPackument ? yield* nowMillis : 0;
  const prepared = yield* Effect.try({
    try: () => {
      const filteredBody: JsonRecord = input.filterPackument
        ? filterPackumentByReleaseAge(body, {
            minReleaseAgeSeconds: input.config.minReleaseAgeSeconds,
            nowMs,
          })
        : body;
      // Release-age filtering needs the full packument for `time`; clients that
      // asked for install metadata still get the smaller abbreviated document.
      return filterPackument && input.abbreviate
        ? abbreviatedPackumentToJsonObject(abbreviatePackument(toNpmJsonObject(filteredBody)))
        : filteredBody;
    },
    catch: (cause) => new UpstreamMetadataRewriteError({ cause }),
  }).pipe(
    Effect.tapError(() =>
      Effect.logWarning('upstream metadata rewrite failed').pipe(
        Effect.annotateLogs({
          event: 'npm.upstream.metadata_rewrite_failed',
          upstreamId: upstream.id,
        }),
      ),
    ),
    Effect.orElseSucceed(() => null),
  );
  if (prepared === null) {
    return null;
  }

  const pinSignatures = yield* signTarballPins(
    input.config,
    input.packageName,
    upstream.id,
    collectRemoteTarballNames(prepared),
  );
  return yield* Effect.try({
    try: () => encodeJsonObject(input.rewrite(prepared, upstream, pinSignatures)),
    catch: (cause) => new UpstreamMetadataRewriteError({ cause }),
  }).pipe(
    Effect.tapError(() =>
      Effect.logWarning('upstream metadata serialization failed').pipe(
        Effect.annotateLogs({
          event: 'npm.upstream.metadata_serialize_failed',
          upstreamId: upstream.id,
        }),
      ),
    ),
    Effect.orElseSucceed(() => null),
  );
});

/**
 * Answers a client whose conditional request the upstream confirmed unchanged.
 */
function notModifiedMetadata(
  input: UpstreamJsonInput,
  upstreamResponse: Response,
  upstreamId: string,
  identity: string | null,
): UpstreamMetadataResult {
  return {
    response: new Response(null, {
      status: 304,
      headers: upstreamMetadataHeaders(
        upstreamResponse.headers,
        input.contentType,
        input.vary,
        identity,
      ),
    }),
    upstreamId,
  };
}

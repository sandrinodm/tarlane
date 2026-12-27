import { Effect } from 'effect';

import type { UpstreamRegistry } from './config.ts';
import type { TarballCheck } from './tarball-validation.ts';

import { errorResponse } from '../http/errors.ts';
import { RegistryConfig } from '../runtime/config.ts';
import {
  cacheTarballWhileStreaming,
  readCachedTarball,
  sanitizeTarballContentType,
  TARBALL_SANDBOX_CSP,
  upstreamCacheIdentity,
  upstreamConditionalHeader,
  upstreamEntityTag,
  upstreamTarballCacheControl,
  upstreamTarballCacheKey,
  verifyUpstreamPin,
} from './cache.ts';
import { getNpmPassthroughConfigFor } from './config.ts';
import { fetchUpstream } from './http.ts';
import { UPSTREAM_PIN_SIG_PARAM } from './metadata-rewrite.ts';
import {
  matchesUpstreamDigests,
  upstreamTarballRequestHeaders,
  validateUpstreamTarball,
  versionFromTarballName,
} from './tarball-validation.ts';

export { versionFromTarballName } from './tarball-validation.ts';

/**
 * Query parameter that pins a rewritten tarball URL to one upstream registry.
 */
const UPSTREAM_PIN_PARAM = 'npm_upstream';

/**
 * Query parameter that pins a rewritten tarball URL to one concrete version.
 */
const VERSION_PIN_PARAM = 'npm_version';

/**
 * Successful upstream tarball response and the registry that served it.
 */
type UpstreamTarballResult = {
  /**
   * Local response returned to the npm client.
   */
  response: Response;

  /**
   * Upstream registry identifier from DB configuration.
   */
  upstreamId: string;
};

/**
 * Outcome of evaluating one upstream registry in priority order.
 */
type SingleTarballOutcome =
  | { readonly kind: 'resolved'; readonly result: UpstreamTarballResult }
  | { readonly kind: 'continue' }
  | { readonly kind: 'stop_not_found' };

/**
 * Resolves which upstreams may be queried for a tarball request, ensuring unauthenticated
 * `npm_upstream` hints can never bypass higher-priority upstreams or `onError='stop'` policies.
 */
const resolveTarballUpstreams = Effect.fnUntraced(function* (
  configured: Array<UpstreamRegistry>,
  packageName: string,
  tarballName: string,
  requestUrl: string,
) {
  const upstreamHint = pinFromUrl(requestUrl, UPSTREAM_PIN_PARAM);
  if (upstreamHint === null) {
    return configured;
  }

  const hintedIndex = configured.findIndex((upstream) => upstream.id === upstreamHint);
  const first = configured[0];
  // Pinning the highest-priority upstream skips nothing above it.
  if (hintedIndex === 0 && first !== undefined) {
    return [first];
  }

  const verified = yield* verifyUpstreamPin({
    packageName,
    tarballName,
    upstreamId: upstreamHint,
    signature: pinFromUrl(requestUrl, UPSTREAM_PIN_SIG_PARAM),
  });
  if (!verified) {
    return configured;
  }

  const hinted = hintedIndex > 0 ? configured[hintedIndex] : undefined;
  return hinted === undefined ? [] : [hinted];
});

/**
 * Streams tarball bytes from ordered upstreams after the local registry misses.
 *
 * Each upstream is evaluated in priority order: release-age validation, then that upstream's R2
 * cache, then live fetch from that upstream, before consulting any lower-priority upstream.
 */
export const fetchUpstreamTarball = Effect.fn('fetchUpstreamTarball')(function* (
  packageName: string,
  tarballName: string,
  request: Request,
) {
  // An empty name or a dot segment would request another upstream path.
  if (tarballName === '' || tarballName === '.' || tarballName === '..') {
    return null;
  }

  const config = yield* getNpmPassthroughConfigFor(packageName);
  if (!config.enabled || config.upstreams.length === 0) {
    return null;
  }

  const upstreams = yield* resolveTarballUpstreams(
    config.upstreams,
    packageName,
    tarballName,
    request.url,
  );
  if (upstreams.length === 0) {
    return null;
  }

  const versionHint =
    pinFromUrl(request.url, VERSION_PIN_PARAM) ?? versionFromTarballName(packageName, tarballName);
  if (config.minReleaseAgeSeconds > 0 && versionHint === null) {
    return null;
  }

  const { requireAuth } = yield* RegistryConfig;
  const check: TarballCheck = {
    packageName,
    tarballName,
    versionHint,
    minReleaseAgeSeconds: config.minReleaseAgeSeconds,
    request,
    shared: !requireAuth,
  };
  // Only complete (non-range) reads are served from or written to cache.
  const cacheable = request.headers.get('Range') === null;
  const encodedName = encodeURIComponent(check.packageName);
  const path = `${encodedName}/-/${encodeURIComponent(check.tarballName)}`;

  for (const upstream of upstreams) {
    const outcome = yield* tryTarballFromOneUpstream({
      upstream,
      path,
      check,
      cacheable,
    });
    if (outcome.kind === 'resolved') {
      return outcome.result;
    }

    if (outcome.kind === 'stop_not_found') {
      return null;
    }
  }

  return null;
});

/**
 * Evaluates one upstream in priority order: release-age check, R2 cache lookup, then live fetch.
 */
const tryTarballFromOneUpstream = Effect.fnUntraced(function* (params: {
  upstream: UpstreamRegistry;
  path: string;
  check: TarballCheck;
  cacheable: boolean;
}) {
  const { upstream, path, check, cacheable } = params;
  const blocked = yield* checkTarballReleaseAge(upstream, check);
  if (blocked !== null) {
    return blocked;
  }

  const identity = yield* upstreamCacheIdentity(upstream);
  if (cacheable && identity !== null) {
    const cached = yield* readCachedTarball(
      upstreamTarballCacheKey(identity, check.packageName, check.tarballName),
      check.request,
      identity,
      check.shared,
    );
    if (cached !== null) {
      return {
        kind: 'resolved',
        result: { response: cached, upstreamId: upstream.id },
      } satisfies SingleTarballOutcome;
    }
  }

  return yield* fetchLiveTarball({ upstream, path, check, identity, cacheable });
});

/**
 * Evaluates the release-age gate for one upstream, returning null when the tarball may proceed.
 */
const checkTarballReleaseAge = Effect.fnUntraced(function* (
  upstream: UpstreamRegistry,
  check: TarballCheck,
) {
  if (check.minReleaseAgeSeconds <= 0) {
    return null;
  }

  const validation = yield* validateUpstreamTarball(upstream, check, check.versionHint);
  if (validation.ok) {
    return null;
  }

  if (validation.kind === 'blocked') {
    return { kind: 'stop_not_found' } satisfies SingleTarballOutcome;
  }

  if (validation.kind === 'not_found' || upstream.onError === 'continue') {
    return { kind: 'continue' } satisfies SingleTarballOutcome;
  }

  return {
    kind: 'resolved',
    result: badGatewayTarball(upstream),
  } satisfies SingleTarballOutcome;
});

/**
 * Fetches a live tarball response from one upstream, streaming and caching on 200.
 */
const fetchLiveTarball = Effect.fnUntraced(function* (params: {
  upstream: UpstreamRegistry;
  path: string;
  check: TarballCheck;
  identity: string | null;
  cacheable: boolean;
}) {
  const { upstream, path, check, identity, cacheable } = params;
  const ifNoneMatch = upstreamConditionalHeader(check.request, identity);
  const response = yield* fetchUpstream(
    upstream,
    path,
    upstreamTarballRequestHeaders(check.request, { ifNoneMatch }),
  );
  if (response.status === 404) {
    yield* discardBody(response);
    return { kind: 'continue' } satisfies SingleTarballOutcome;
  }

  if (response.status === 304 && ifNoneMatch !== null) {
    yield* discardBody(response);
    return {
      kind: 'resolved',
      result: {
        response: new Response(null, {
          status: 304,
          headers: tarballHeaders(response.headers, 304, identity, check.shared),
        }),
        upstreamId: upstream.id,
      },
    } satisfies SingleTarballOutcome;
  }

  if (!response.ok || response.body === null) {
    yield* discardBody(response);
    return upstream.onError === 'continue'
      ? ({ kind: 'continue' } satisfies SingleTarballOutcome)
      : ({ kind: 'resolved', result: badGatewayTarball(upstream) } satisfies SingleTarballOutcome);
  }

  const byteStream = toByteStream(response.body);
  const sanitizedContentType = sanitizeTarballContentType(response.headers.get('Content-Type'));
  const body =
    cacheable && identity !== null && response.status === 200
      ? yield* cacheTarballWhileStreaming({
          key: upstreamTarballCacheKey(identity, check.packageName, check.tarballName),
          body: byteStream,
          contentLength: response.headers.get('Content-Length'),
          contentType: sanitizedContentType,
          verify: (digests) =>
            matchesUpstreamDigests(upstream, check.packageName, check.versionHint, digests),
        })
      : byteStream;
  return {
    kind: 'resolved',
    result: {
      response: new Response(body, {
        status: response.status,
        headers: tarballHeaders(response.headers, response.status, identity, check.shared),
      }),
      upstreamId: upstream.id,
    },
  } satisfies SingleTarballOutcome;
});

/**
 * Narrows a Workers `Response.body` stream (`ReadableStream<unknown>`) to `Uint8Array` chunks.
 */
function toByteStream(stream: ReadableStream<unknown>): ReadableStream<Uint8Array> {
  return stream.pipeThrough(
    new TransformStream<unknown, Uint8Array>({
      transform(chunk, controller) {
        if (ArrayBuffer.isView(chunk)) {
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        }
      },
    }),
  );
}

/**
 * The generic 502 answer for an upstream that failed and has no fallback left to try.
 */
function badGatewayTarball(upstream: UpstreamRegistry): UpstreamTarballResult {
  return {
    response: errorResponse(
      502,
      'bad_gateway',
      'upstream registry request failed',
      'E_UPSTREAM_FAILED',
    ),
    upstreamId: upstream.id,
  };
}

/**
 * Releases the connection of a response that is not being served.
 *
 * A response the registry drops (a 404 it moves past, a 304 it answers itself, an error it
 * replaces) still holds its body open; an upstream that keeps it streaming would keep the
 * connection too.
 */
const discardBody = (response: Response) =>
  Effect.promise(() => (response.body?.cancel() ?? Promise.resolve()).catch(() => undefined));

/**
 * Builds local tarball headers from the upstream response metadata, enforcing an allowlisted
 * archive MIME type, `nosniff`, and a sandbox CSP.
 */
function tarballHeaders(
  upstreamHeaders: Headers,
  status: number,
  identity: string | null,
  shared: boolean,
): Headers {
  const headers = new Headers();
  const acceptRanges = upstreamHeaders.get('Accept-Ranges');
  const contentLength = upstreamHeaders.get('Content-Length');
  const contentRange = upstreamHeaders.get('Content-Range');
  const contentType = upstreamHeaders.get('Content-Type');
  const etag = upstreamHeaders.get('ETag');
  headers.set('Cache-Control', upstreamTarballCacheControl(shared, status));
  headers.set('Vary', 'Authorization');
  headers.set('Content-Type', sanitizeTarballContentType(contentType));
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Content-Security-Policy', TARBALL_SANDBOX_CSP);
  if (acceptRanges !== null) {
    headers.set('Accept-Ranges', acceptRanges);
  }

  if (contentLength !== null) {
    headers.set('Content-Length', contentLength);
  }

  if (contentRange !== null) {
    headers.set('Content-Range', contentRange);
  }

  if (identity !== null && etag !== null) {
    headers.set('ETag', upstreamEntityTag(identity, etag));
  }

  return headers;
}

/**
 * Reads a non-blank pin from the query of a rewritten tarball URL, or null when absent.
 */
function pinFromUrl(value: string, param: string): string | null {
  const hint = new URL(value).searchParams.get(param);
  return hint === null || hint.trim().length === 0 ? null : hint;
}

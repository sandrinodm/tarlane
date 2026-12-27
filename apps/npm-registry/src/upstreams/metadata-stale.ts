import { Effect } from 'effect';

import type { UpstreamRegistry } from './config.ts';

import {
  recallUpstreamMetadata,
  upstreamCacheIdentity,
  upstreamMetadataCacheRequest,
} from './cache.ts';
import { upstreamErrorResponse, upstreamMetadataHeaders } from './metadata-rewrite.ts';

/**
 * Successful upstream metadata response and the registry that served it.
 */
export type UpstreamMetadataResult = {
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
 * The document to look up and the headers its response carries.
 */
type StaleMetadataInput = {
  /**
   * Upstream path relative to the registry base URL.
   */
  readonly path: string;

  /**
   * Content type returned to the npm client.
   */
  readonly contentType: string;

  /**
   * Vary header returned to the npm client.
   */
  readonly vary: string;
};

/**
 * Serves the last remembered upstream metadata from only the upstreams that actually failed,
 * falling back to the usual 502 when nothing was remembered.
 */
export const staleOrUpstreamError = Effect.fnUntraced(function* (
  input: StaleMetadataInput,
  failedUpstreams: ReadonlyArray<UpstreamRegistry>,
  variant: string,
  upstreamId: string,
) {
  return (
    (yield* staleMetadata(input, failedUpstreams, variant)) ??
    ({ response: upstreamErrorResponse(), upstreamId } satisfies UpstreamMetadataResult)
  );
});

/**
 * Looks up remembered metadata only for the upstreams that actually failed during this request, in
 * priority order, so `onError='stop'` is never bypassed and 404-removed packages are never
 * resurrected.
 */
export const staleMetadata = Effect.fnUntraced(function* (
  input: StaleMetadataInput,
  failedUpstreams: ReadonlyArray<UpstreamRegistry>,
  variant: string,
) {
  for (const upstream of failedUpstreams) {
    const identity = yield* upstreamCacheIdentity(upstream);
    if (identity === null) {
      continue;
    }

    const cached = yield* recallUpstreamMetadata(
      upstreamMetadataCacheRequest(identity, variant, input.path),
    );
    if (cached !== null) {
      yield* Effect.logWarning('serving stale upstream metadata').pipe(
        Effect.annotateLogs({
          event: 'npm.passthrough.metadata.stale',
          upstreamId: upstream.id,
          path: input.path,
        }),
      );
      return {
        response: new Response(cached, {
          status: 200,
          headers: upstreamMetadataHeaders(new Headers(), input.contentType, input.vary, null),
        }),
        upstreamId: upstream.id,
      } satisfies UpstreamMetadataResult;
    }
  }

  return null;
});

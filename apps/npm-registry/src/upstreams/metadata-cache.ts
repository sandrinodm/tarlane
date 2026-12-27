import { BackgroundWork } from '@tarlane/workers';
import { Effect } from 'effect';

/**
 * How long a remembered upstream metadata document may be served when every upstream is failing.
 */
const STALE_METADATA_SECONDS = 7 * 24 * 60 * 60;

/**
 * Synthetic origin for Cache API keys; it is never fetched.
 */
const METADATA_CACHE_ORIGIN = 'https://npm-passthrough-cache.invalid';

/**
 * Builds the Cache API request used to remember one upstream metadata body.
 */
export function upstreamMetadataCacheRequest(
  identity: string,
  variant: string,
  path: string,
): Request {
  return new Request(`${METADATA_CACHE_ORIGIN}/${encodeURIComponent(identity)}/${variant}/${path}`);
}

/**
 * Remembers the latest successful upstream metadata body for outage fallback.
 */
export const rememberUpstreamMetadata = Effect.fn('rememberUpstreamMetadata')(function* (
  cacheRequest: Request,
  body: string,
  contentType: string,
) {
  const cache = metadataCache();
  if (cache === null) {
    return;
  }

  const background = yield* BackgroundWork;
  background.waitUntil(
    cache.put(
      cacheRequest,
      new Response(body, {
        headers: {
          'Cache-Control': `public, max-age=${STALE_METADATA_SECONDS}`,
          'Content-Type': contentType,
        },
      }),
    ),
  );
});

/**
 * Returns the remembered metadata body when upstreams are failing.
 */
export const recallUpstreamMetadata = Effect.fn('recallUpstreamMetadata')(function* (
  cacheRequest: Request,
) {
  const cache = metadataCache();
  if (cache === null) {
    return null;
  }

  const cached = yield* Effect.tryPromise({
    try: () => cache.match(cacheRequest),
    catch: () => 'cache_match_failed' as const,
  }).pipe(Effect.orElseSucceed(() => undefined));
  return cached === undefined
    ? null
    : yield* Effect.tryPromise({
        try: () => cached.text(),
        catch: () => 'cache_read_failed' as const,
      }).pipe(Effect.orElseSucceed(() => null));
});

/**
 * Deletes a remembered upstream metadata body when the upstream authoritatively returns 404, so a
 * removed or unpublished package is never resurrected by a later fallback.
 */
export const forgetUpstreamMetadata = Effect.fn('forgetUpstreamMetadata')(function* (
  cacheRequest: Request,
) {
  const cache = metadataCache();
  if (cache === null) {
    return;
  }

  yield* Effect.tryPromise({
    try: () => cache.delete(cacheRequest),
    catch: () => 'cache_delete_failed' as const,
  }).pipe(Effect.ignore);
});

/**
 * Returns the Worker's default cache, or null outside the Workers runtime.
 */
function metadataCache(): Cache | null {
  if (typeof caches === 'undefined') {
    return null;
  }

  return caches.default;
}

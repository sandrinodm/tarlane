import { jsonHeaders } from './responses.ts';

/**
 * Cache-Control for private metadata: callers may store it but must revalidate before reuse.
 */
const REVALIDATE_CACHE_CONTROL = 'private, max-age=0, must-revalidate';

/**
 * One year in seconds, the lifetime of immutable tarball bytes.
 */
const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60;

/**
 * Builds cache headers for package metadata documents.
 *
 * Packuments are private to the authenticated caller but can revalidate through the metadata
 * revision ETag. `Accept` is part of `Vary` because npm requests both full and abbreviated metadata
 * for the same URL.
 */
export function packumentCacheHeaders(etag: string, extra?: HeadersInit): Headers {
  const headers = jsonHeaders(extra);
  headers.set('Cache-Control', REVALIDATE_CACHE_CONTROL);
  headers.set('ETag', etag);
  headers.set('Vary', 'Accept, Authorization');
  return headers;
}

/**
 * Builds cache headers for version manifest responses.
 *
 * Version manifests are still private registry metadata, so callers may cache locally but must
 * revalidate before reuse.
 */
export function versionManifestCacheHeaders(extra?: HeadersInit): Headers {
  const headers = jsonHeaders(extra);
  headers.set('Cache-Control', REVALIDATE_CACHE_CONTROL);
  headers.set('Vary', 'Authorization');
  return headers;
}

/**
 * Builds immutable cache headers for tarball bytes stored in R2.
 *
 * Tarball URLs include package version identity and should not change once published, so the bytes
 * may be cached for a year. Shared caches (CDNs and proxies) may only keep them when anyone could
 * fetch them anyway; `public` explicitly allows a shared cache to store a response to an
 * authenticated request, so private tarballs are marked `private`.
 */
export function tarballCacheHeaders(input: {
  /**
   * MIME type stored with the attachment metadata.
   */
  contentType: string;

  /**
   * R2-provided entity tag used for conditional tarball requests.
   */
  etag: string;

  /**
   * R2 object size in bytes.
   */
  size: number;

  /**
   * Whether the tarball is readable without a token.
   */
  shared: boolean;
}): Headers {
  const headers = new Headers();
  headers.set(
    'Cache-Control',
    `${input.shared ? 'public' : 'private'}, max-age=${ONE_YEAR_SECONDS}, immutable`,
  );
  headers.set('Content-Length', String(input.size));
  headers.set('Content-Type', input.contentType);
  headers.set('ETag', input.etag);
  if (!input.shared) {
    headers.set('Vary', 'Authorization');
  }

  return headers;
}

/**
 * Builds JSON headers for authenticated responses that must not be cached.
 *
 * Search, audit compatibility, and admin views can reveal token-specific data or operational state,
 * so they should not be stored by intermediaries.
 */
export function noStoreCacheHeaders(extra?: HeadersInit): Headers {
  const headers = jsonHeaders(extra);
  headers.set('Cache-Control', 'no-store');
  headers.set('Vary', 'Authorization');
  return headers;
}

/**
 * Creates a conditional request response while preserving cache metadata.
 *
 * HTTP clients expect `304` responses to repeat validators and cache-control headers so the cached
 * entity can be updated without a response body.
 */
export function notModified(headers: Headers): Response {
  return new Response(null, {
    status: 304,
    headers,
  });
}

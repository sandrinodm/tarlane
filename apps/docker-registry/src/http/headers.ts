/**
 * Docker Distribution protocol version header value.
 */
const dockerDistributionApiVersion = 'registry/2.0';

/**
 * Builds response headers shared by Docker Distribution endpoints.
 */
export function dockerHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  headers.set('Docker-Distribution-Api-Version', dockerDistributionApiVersion);
  return headers;
}

/**
 * Headers of a list response (tags, catalog, referrers). Like manifests and blobs, a list depends
 * on who asks, so no shared cache may keep it.
 */
export function listHeaders(contentType: string): Headers {
  return dockerHeaders({
    'Cache-Control': 'private, no-cache',
    'Content-Type': contentType,
    Vary: 'Authorization',
  });
}

/**
 * Weak comparison for GET and HEAD. Distribution also accepts a bare digest. Registry digests never
 * contain quotes or commas.
 */
export function matchesDigest(headers: Headers, digest: string): boolean {
  const value = headers.get('If-None-Match');
  if (value === null) {
    return false;
  }

  const quoted = `"${digest}"`;
  return (
    value === '*' ||
    value.split(',').some((item) => {
      const tag = item.trim();
      return tag === quoted || tag === `W/${quoted}` || tag === digest;
    })
  );
}

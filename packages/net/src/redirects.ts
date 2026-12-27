/**
 * HTTP status codes that carry a `Location` redirect.
 */
export const redirectStatuses = new Set([301, 302, 303, 307, 308]);

/**
 * Redirect statuses after which a non-GET/HEAD request is retried as a bodyless GET.
 */
const methodChangingRedirectStatuses = new Set([301, 302, 303]);

/**
 * Headers that describe a request body and are dropped with it.
 */
const requestBodyHeaders = [
  'content-encoding',
  'content-language',
  'content-length',
  'content-location',
  'content-type',
];

/**
 * Request headers kept when a redirect crosses origins; credentials such as `Authorization`,
 * `Cookie`, and signatures never reach another origin.
 */
const crossOriginSafeHeaders = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'content-language',
  'content-type',
  'user-agent',
]);

/**
 * Builds the request for the next redirect hop.
 *
 * 301/302/303 replay non-GET/HEAD requests as a bodyless GET, and a hop to a different origin keeps
 * only safelisted headers so credentials and signatures are not sent to the new origin.
 */
export function redirectRequestInit(
  init: RequestInit,
  status: number,
  from: URL,
  to: URL,
): RequestInit {
  const headers = new Headers(init.headers);
  const next: RequestInit = { ...init, headers };
  const method = (init.method ?? 'GET').toUpperCase();
  if (methodChangingRedirectStatuses.has(status) && method !== 'GET' && method !== 'HEAD') {
    next.method = 'GET';
    next.body = null;
    for (const name of requestBodyHeaders) {
      headers.delete(name);
    }
  }

  if (from.origin !== to.origin) {
    const names: Array<string> = [];
    headers.forEach((_value, name) => {
      names.push(name);
    });
    for (const name of names) {
      if (!crossOriginSafeHeaders.has(name)) {
        headers.delete(name);
      }
    }
  }

  return next;
}

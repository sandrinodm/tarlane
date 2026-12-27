/**
 * Creates JSON response headers with a default content type.
 *
 * Callers can provide additional headers, but this helper guarantees registry JSON responses
 * advertise UTF-8 JSON unless a route intentionally overrides the content type.
 */
export function jsonHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  if (!headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json; charset=utf-8');
  }

  return headers;
}

/**
 * Creates JSON headers that explicitly disable caching.
 *
 * Health checks and other volatile registry responses can use this to avoid intermediaries serving
 * stale operational state.
 */
export function noStoreHeaders(extra?: HeadersInit): Headers {
  const headers = jsonHeaders(extra);
  headers.set('Cache-Control', 'no-store');
  return headers;
}

/**
 * Serializes a value into a JSON Response.
 *
 * This keeps response construction consistent across route handlers and shared error helpers while
 * still allowing status and custom headers through `ResponseInit`.
 */
export function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: jsonHeaders(init.headers),
  });
}

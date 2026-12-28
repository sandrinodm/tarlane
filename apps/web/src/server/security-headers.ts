/**
 * Content Security Policy for dashboard documents.
 *
 * Script entry points are same-origin. Only numeric chart positions use inline styles. Framing,
 * plugins, base-URL rewrites and cross-origin form posts are blocked.
 */
export function contentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * Random bytes in one CSP nonce. 16 bytes (128 bits) is enough that an attacker cannot guess the
 * nonce for a response.
 */
const CSP_NONCE_BYTES = 16;

/**
 * Creates a random, base64-encoded CSP nonce for one request.
 */
export function createCspNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(CSP_NONCE_BYTES));
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary);
}

/**
 * Response headers applied to every dashboard response.
 */
export const securityHeaders = {
  /**
   * Dynamic pages can contain per-user data, CSP nonces and sign-in state.
   */
  'Cache-Control': 'private, no-store',

  /**
   * Isolates the dashboard window from cross-origin openers.
   */
  'Cross-Origin-Opener-Policy': 'same-origin',

  /**
   * Disables powerful browser features the dashboard never uses.
   */
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',

  /**
   * Keeps dashboard URLs out of cross-origin referrers.
   */
  'Referrer-Policy': 'same-origin',

  /**
   * Pins browsers to HTTPS for a year.
   */
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',

  /**
   * Stops MIME sniffing of responses.
   */
  'X-Content-Type-Options': 'nosniff',

  /**
   * Blocks framing in browsers without frame-ancestors support.
   */
  'X-Frame-Options': 'DENY',
} as const satisfies Readonly<Record<string, string>>;

/**
 * Returns a response carrying the security headers, keeping any header a route already set.
 * Responses such as `Response.redirect` have immutable headers, so the headers are copied onto a
 * new response.
 */
export function withSecurityHeaders(response: Response, nonce: string): Response {
  const headers = new Headers(response.headers);
  if (!headers.has('Content-Security-Policy')) {
    headers.set('Content-Security-Policy', contentSecurityPolicy(nonce));
  }

  for (const [name, value] of Object.entries(securityHeaders)) {
    if (!headers.has(name)) {
      headers.set(name, value);
    }
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

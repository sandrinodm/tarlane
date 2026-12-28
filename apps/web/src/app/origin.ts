/**
 * Paths that identity providers call server to server. They carry no cookies and no Origin, Referer
 * or Sec-Fetch-Site headers, and authenticate with a signed token instead, so only these exact
 * paths skip the CSRF check.
 */
export const csrfExemptPaths: ReadonlySet<string> = new Set([
  '/api/auth/auth0/backchannel-logout',
  '/api/auth/okta/global-token-revocation',
]);

/**
 * Returns whether the CSRF check applies to a request: state-changing methods except the exact
 * identity provider logout endpoints.
 */
export function requiresCsrfCheck(request: Request): boolean {
  return (
    request.method !== 'GET' &&
    request.method !== 'HEAD' &&
    !csrfExemptPaths.has(new URL(request.url).pathname)
  );
}

/**
 * Require direct evidence of a same-origin request for dashboard writes.
 */
export function acceptsOrigin(request: Request): boolean {
  if (!requiresCsrfCheck(request)) {
    return true;
  }

  const site = request.headers.get('Sec-Fetch-Site');
  const origin = request.headers.get('Origin');
  const target = new URL(request.url).origin;
  if (site !== null && site !== 'same-origin') {
    return false;
  }

  if (origin !== null) {
    return origin === target;
  }

  if (site === 'same-origin') {
    return true;
  }

  const referer = request.headers.get('Referer');
  return referer !== null && URL.canParse(referer) && new URL(referer).origin === target;
}

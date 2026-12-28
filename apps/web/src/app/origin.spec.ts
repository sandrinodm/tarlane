import { describe, expect, it } from 'vite-plus/test';

import { acceptsOrigin, csrfExemptPaths, requiresCsrfCheck } from './origin.ts';

/**
 * Exercise the same origin check used at the Worker boundary.
 */
async function runCsrf(url: string, init: RequestInit) {
  const passed = acceptsOrigin(new Request(url, init));
  return { passed, status: passed ? null : 403 };
}

const auth0Url = 'https://dashboard.example/api/auth/auth0/backchannel-logout';
const oktaUrl = 'https://dashboard.example/api/auth/okta/global-token-revocation';

describe('CSRF protection', () => {
  it('exempts exactly the two identity provider logout paths', () => {
    expect([...csrfExemptPaths].toSorted()).toEqual([
      '/api/auth/auth0/backchannel-logout',
      '/api/auth/okta/global-token-revocation',
    ]);
  });

  it.each([auth0Url, oktaUrl])('lets a header-less POST reach %s', async (url) => {
    expect(await runCsrf(url, { method: 'POST' })).toEqual({ passed: true, status: null });
    expect(
      await runCsrf(url, {
        method: 'POST',
        headers: { 'Sec-Fetch-Site': 'cross-site', Origin: 'https://evil.example' },
      }),
    ).toEqual({ passed: true, status: null });
  });

  it.each([
    'https://dashboard.example/api/auth/auth0/backchannel-logout/',
    'https://dashboard.example/api/auth/auth0/backchannel-logout/extra',
    'https://dashboard.example/api/auth/auth0/callback',
    'https://dashboard.example/api/auth/okta/global-token-revocation2',
    'https://dashboard.example/api/auth/logout',
    'https://dashboard.example/_serverFn/abc',
    'https://dashboard.example/',
    'https://dashboard.example/api/auth/logout?next=/api/auth/auth0/backchannel-logout',
  ])('still rejects a header-less POST to %s', async (url) => {
    expect(await runCsrf(url, { method: 'POST' })).toEqual({ passed: false, status: 403 });
  });

  it('still rejects cross-site POSTs to other paths and accepts same-origin ones', async () => {
    const url = 'https://dashboard.example/api/auth/logout';
    expect(
      await runCsrf(url, { method: 'POST', headers: { 'Sec-Fetch-Site': 'cross-site' } }),
    ).toEqual({
      passed: false,
      status: 403,
    });
    expect(
      await runCsrf(url, { method: 'POST', headers: { Origin: 'https://evil.example' } }),
    ).toEqual({
      passed: false,
      status: 403,
    });
    expect(
      await runCsrf(url, { method: 'POST', headers: { 'Sec-Fetch-Site': 'same-origin' } }),
    ).toEqual({
      passed: true,
      status: null,
    });
  });

  it.each([
    [{ Origin: 'https://dashboard.example' }, true],
    [{ Origin: 'null' }, false],
    [{ Origin: 'http://dashboard.example' }, false],
    [{ Origin: 'https://dashboard.example:8443' }, false],
    [{ 'Sec-Fetch-Site': 'same-site' }, false],
    [{ 'Sec-Fetch-Site': 'none' }, false],
    [{ 'Sec-Fetch-Site': 'same-origin', Origin: 'https://evil.example' }, false],
    [{ 'Sec-Fetch-Site': 'cross-site', Origin: 'https://dashboard.example' }, false],
    [{ Referer: 'https://dashboard.example/npm/packages' }, true],
    [{ Referer: 'https://evil.example/' }, false],
    [{ Referer: 'https://dashboard.example.evil.example/' }, false],
    [{ Referer: 'not a url' }, false],
    [{ Origin: 'https://evil.example', Referer: 'https://dashboard.example/' }, false],
  ])('judges a POST with %j: accepted is %s', async (headers, passed) => {
    const request = new Request('https://dashboard.example/users', { method: 'POST' });
    for (const [name, value] of Object.entries(headers)) {
      request.headers.set(name, value);
    }

    expect(acceptsOrigin(request)).toBe(passed);
  });

  it('applies the check to every state-changing method outside the exempt paths', () => {
    expect(
      requiresCsrfCheck(new Request('https://dashboard.example/x', { method: 'DELETE' })),
    ).toBe(true);
    expect(requiresCsrfCheck(new Request('https://dashboard.example/x', { method: 'PUT' }))).toBe(
      true,
    );
    expect(requiresCsrfCheck(new Request('https://dashboard.example/x', { method: 'GET' }))).toBe(
      false,
    );
    expect(requiresCsrfCheck(new Request(auth0Url, { method: 'POST' }))).toBe(false);
  });
});

import { describe, expect, it } from 'vite-plus/test';

import {
  contentSecurityPolicy,
  createCspNonce,
  securityHeaders,
  withSecurityHeaders,
} from './security-headers.ts';

describe('dashboard security headers', () => {
  it('adds the security headers to responses', () => {
    const response = withSecurityHeaders(
      new Response('ok', { status: 201, headers: { 'Content-Type': 'text/plain' } }),
      'abc123',
    );
    expect(response.status).toBe(201);
    expect(response.headers.get('Content-Type')).toBe('text/plain');
    for (const [name, value] of Object.entries(securityHeaders)) {
      expect(response.headers.get(name)).toBe(value);
    }

    expect(response.headers.get('Content-Security-Policy')).toBe(contentSecurityPolicy('abc123'));
    expect(response.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
  });

  it('keeps headers a route already set', () => {
    const response = withSecurityHeaders(
      new Response(null, { headers: { 'Content-Security-Policy': "default-src 'none'; sandbox" } }),
      'abc123',
    );
    expect(response.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
  });

  it('defaults dynamic responses to no-store and preserves stricter route policies', () => {
    expect(withSecurityHeaders(new Response('page'), 'nonce').headers.get('Cache-Control')).toBe(
      'private, no-store',
    );
    const explicit = new Response(null, { headers: { 'Cache-Control': 'no-store' } });
    expect(withSecurityHeaders(explicit, 'nonce').headers.get('Cache-Control')).toBe('no-store');
  });

  it('copies immutable redirect responses', () => {
    const response = withSecurityHeaders(
      Response.redirect('https://dashboard.example.com/login', 302),
      'abc123',
    );
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('https://dashboard.example.com/login');
    expect(response.headers.get('X-Frame-Options')).toBe('DENY');
  });

  it('allows inline scripts only with the request nonce', () => {
    const policy = contentSecurityPolicy('abc123');
    const scriptSrc = policy.split('; ').find((directive) => directive.startsWith('script-src'));
    expect(scriptSrc).toBe("script-src 'self' 'nonce-abc123'");
    expect(policy).not.toContain("script-src 'self' 'unsafe-inline'");
  });

  it('creates unique base64 nonces', () => {
    const first = createCspNonce();
    expect(first).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(createCspNonce()).not.toBe(first);
  });
});

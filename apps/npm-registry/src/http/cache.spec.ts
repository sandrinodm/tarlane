import { describe, expect, it } from 'vitest';

import {
  noStoreCacheHeaders,
  packumentCacheHeaders,
  tarballCacheHeaders,
  versionManifestCacheHeaders,
} from './cache.ts';

describe('cache header helpers', () => {
  it('builds private packument cache headers', () => {
    const headers = packumentCacheHeaders('"1-abc"');
    expect(headers.get('Cache-Control')).toBe('private, max-age=0, must-revalidate');
    expect(headers.get('ETag')).toBe('"1-abc"');
    expect(headers.get('Vary')).toBe('Accept, Authorization');
  });

  it('builds private version manifest cache headers', () => {
    const headers = versionManifestCacheHeaders();
    expect(headers.get('Cache-Control')).toBe('private, max-age=0, must-revalidate');
    expect(headers.get('Vary')).toBe('Authorization');
  });

  it('builds immutable tarball cache headers', () => {
    const headers = tarballCacheHeaders({
      contentType: 'application/octet-stream',
      etag: '"r2-etag"',
      size: 12,
      shared: true,
    });
    expect(headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect(headers.get('Content-Length')).toBe('12');
    expect(headers.get('Content-Type')).toBe('application/octet-stream');
    expect(headers.get('ETag')).toBe('"r2-etag"');
  });

  it('keeps tarballs that need a token out of shared caches', () => {
    const headers = tarballCacheHeaders({
      contentType: 'application/octet-stream',
      etag: '"r2-etag"',
      size: 12,
      shared: false,
    });
    expect(headers.get('Cache-Control')).toBe('private, max-age=31536000, immutable');
  });

  it('builds no-store JSON headers', () => {
    const headers = noStoreCacheHeaders();
    expect(headers.get('Cache-Control')).toBe('no-store');
    expect(headers.get('Content-Type')).toBe('application/json; charset=utf-8');
    expect(headers.get('Vary')).toBe('Authorization');
  });
});

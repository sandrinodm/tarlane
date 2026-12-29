import { describe, expect, it } from 'vite-plus/test';

import {
  extractBasicCredentials,
  extractBearerToken,
  generateTokenSecret,
  hashTokenSecret,
  maskTokenSecret,
  tokenPrefixForSecret,
} from './index.ts';

describe('token secrets', () => {
  it('generates prefixed, URL-safe, unique secrets', () => {
    const first = generateTokenSecret('npm');
    const second = generateTokenSecret('npm');

    expect(first).toMatch(/^npm_[A-Za-z0-9_-]{40}$/);
    expect(generateTokenSecret('dck')).toMatch(/^dck_/);
    expect(generateTokenSecret('dbr')).toMatch(/^dbr_/);
    expect(first).not.toBe(second);
  });

  it('derives lookup prefixes, masks, and stable SHA-256 hashes', async () => {
    const secret = 'npm_1234567890abcdef';
    expect(tokenPrefixForSecret(secret)).toBe('npm_12345678');
    expect(maskTokenSecret(secret)).toBe('npm_12...cdef');
    await expect(hashTokenSecret('abc')).resolves.toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('masks short secrets completely', () => {
    expect(maskTokenSecret('npm_123456')).toBe('...');
    expect(maskTokenSecret('abc')).toBe('...');
    expect(maskTokenSecret('npm_1234567')).toBe('npm_12...4567');
  });

  it('extracts bearer tokens case-insensitively', () => {
    expect(extractBearerToken('Bearer npm_secret')).toBe('npm_secret');
    expect(extractBearerToken('bearer  npm_secret ')).toBe('npm_secret');
    expect(extractBearerToken('Basic abc')).toBeNull();
    expect(extractBearerToken('Bearer ')).toBeNull();
    expect(extractBearerToken(null)).toBeNull();
  });
});

/**
 * Builds a Basic header value from raw bytes, or from text encoded as UTF-8.
 */
function basic(credentials: string | Uint8Array): string {
  const bytes =
    typeof credentials === 'string' ? new TextEncoder().encode(credentials) : credentials;
  return `Basic ${btoa(String.fromCharCode(...bytes))}`;
}

describe('hostile Authorization headers', () => {
  it.each([
    ['Bearer', extractBearerToken],
    ['Basic', extractBasicCredentials],
  ])('reads a long run of spaces after %s in linear time', (scheme, extract) => {
    // A line separator makes the match fail after the spaces. Backtracking over them took seconds.
    const header = `${scheme}${' '.repeat(100_000)}x\u2028y`;
    const start = performance.now();
    expect(extract(header)).toBeNull();
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe('extractBasicCredentials', () => {
  it('reads the username and password, matching the scheme case-insensitively', () => {
    const expected = { username: 'ci-user', password: 'dck_secret' };
    expect(extractBasicCredentials(basic('ci-user:dck_secret'))).toEqual(expected);
    expect(
      extractBasicCredentials(basic('ci-user:dck_secret').replace('Basic', ' basic ')),
    ).toEqual(expected);
  });

  it('keeps colons in the password', () => {
    expect(extractBasicCredentials(basic('user:a:b:c'))).toEqual({
      username: 'user',
      password: 'a:b:c',
    });
  });

  it('accepts an empty username but not an empty password', () => {
    expect(extractBasicCredentials(basic(':npm_secret'))).toEqual({
      username: '',
      password: 'npm_secret',
    });
    expect(extractBasicCredentials(basic('user:'))).toBeNull();
    expect(extractBasicCredentials(basic(':'))).toBeNull();
  });

  it('decodes UTF-8 and keeps the password when the username uses another charset', () => {
    expect(extractBasicCredentials(basic('josé:päss'))).toEqual({
      username: 'josé',
      password: 'päss',
    });
    const latin1 = Uint8Array.from('josé:dck_secret', (char) => char.charCodeAt(0));
    expect(extractBasicCredentials(basic(latin1))?.password).toBe('dck_secret');
  });

  it('rejects missing, malformed and non-Basic headers', () => {
    expect(extractBasicCredentials(null)).toBeNull();
    expect(extractBasicCredentials('Basic ')).toBeNull();
    expect(extractBasicCredentials('Basic %%%')).toBeNull();
    expect(extractBasicCredentials('Bearer npm_secret')).toBeNull();
    expect(extractBasicCredentials(basic('missing-separator'))).toBeNull();
  });
});

import { testEnv } from '@/test/runtime.ts';
import { issuerCases } from '@tarlane/workers/test/issuer-cases';
import { describe, expect, it } from 'vite-plus/test';

import type { Env } from '../env.server.ts';

import {
  getOidcProviderConfig,
  normalizeAuth0Issuer,
  normalizeOktaIssuer,
} from './oidc-providers.server.ts';

/**
 * Builds a complete `Env` from {@link testEnv} with the given overrides.
 */
function makeEnv(overrides: Partial<Env> = {}): Env {
  return { ...testEnv, ...overrides };
}

describe('OIDC provider settings', () => {
  it.each(issuerCases)(
    'normalizes the issuer %j for Okta (%j) and Auth0 (%j)',
    (input, okta, auth0) => {
      expect(normalizeOktaIssuer(input)).toBe(okta);
      expect(normalizeAuth0Issuer(input)).toBe(auth0);
    },
  );

  it('rejects an issuer on a non-default port, leaving the provider unconfigured', () => {
    // The shared table covers the same ports; this case also checks the provider is left
    // unconfigured.
    for (const input of [
      'https://example.okta.com:8443',
      'example.okta.com:8443/oauth2/aus1',
      'https://[::1]:444',
    ]) {
      expect(normalizeOktaIssuer(input)).toBeNull();
      expect(normalizeAuth0Issuer(input)).toBeNull();
    }

    expect(normalizeOktaIssuer('https://example.okta.com:443/oauth2/aus1')).toBe(
      'https://example.okta.com/oauth2/aus1',
    );

    const env = makeEnv({
      OKTA_ISSUER: 'https://example.okta.com:8443',
      OKTA_CLIENT_ID: 'id',
      OKTA_CLIENT_SECRET: 'secret',
      AUTH0_ISSUER: 'tenant.auth0.com:8443',
      AUTH0_CLIENT_ID: 'id',
      AUTH0_CLIENT_SECRET: 'secret',
    });
    expect(getOidcProviderConfig(env, 'okta')).toBeNull();
    expect(getOidcProviderConfig(env, 'auth0')).toBeNull();
  });

  it('builds a provider config only when issuer, client id and secret are set', () => {
    const env = makeEnv({
      OKTA_ISSUER: 'example.okta.com',
      OKTA_CLIENT_ID: 'id',
      OKTA_CLIENT_SECRET: 'secret',
      AUTH0_ISSUER: 'tenant.auth0.com',
      AUTH0_CLIENT_ID: '',
      AUTH0_CLIENT_SECRET: 'secret',
    });
    expect(getOidcProviderConfig(env, 'okta')).toEqual({
      id: 'okta',
      label: 'Okta',
      issuer: 'https://example.okta.com',
      clientId: 'id',
      clientSecret: 'secret',
      scopes: ['openid', 'email', 'profile'],
      tokenAuthMethod: 'client_secret_basic',
      allowedConnections: [],
      maxAgeSeconds: 3600,
    });
    expect(getOidcProviderConfig(env, 'auth0')).toBeNull();
  });

  it('derives max_age from the absolute session lifetime', () => {
    const env = makeEnv({
      OKTA_ISSUER: 'example.okta.com',
      OKTA_CLIENT_ID: 'id',
      OKTA_CLIENT_SECRET: 'secret',
      SESSION_ABSOLUTE_LIFETIME_SECONDS: '7200',
    });
    expect(getOidcProviderConfig(env, 'okta')?.maxAgeSeconds).toBe(7200);
    expect(
      getOidcProviderConfig({ ...env, SESSION_ABSOLUTE_LIFETIME_SECONDS: 'bogus' }, 'okta')
        ?.maxAgeSeconds,
    ).toBe(3600);
  });

  it('defaults Okta to client_secret_basic and Auth0 to client_secret_post', () => {
    const env = makeEnv({
      OKTA_ISSUER: 'example.okta.com',
      OKTA_CLIENT_ID: 'id',
      OKTA_CLIENT_SECRET: 'secret',
      AUTH0_ISSUER: 'tenant.auth0.com',
      AUTH0_CLIENT_ID: 'id',
      AUTH0_CLIENT_SECRET: 'secret',
    });
    expect(getOidcProviderConfig(env, 'okta')?.tokenAuthMethod).toBe('client_secret_basic');
    expect(getOidcProviderConfig(env, 'auth0')?.tokenAuthMethod).toBe('client_secret_post');
  });

  it('applies the token auth method overrides and disables the provider for unsupported values', () => {
    const base = {
      OKTA_ISSUER: 'example.okta.com',
      OKTA_CLIENT_ID: 'id',
      OKTA_CLIENT_SECRET: 'secret',
      AUTH0_ISSUER: 'tenant.auth0.com',
      AUTH0_CLIENT_ID: 'id',
      AUTH0_CLIENT_SECRET: 'secret',
    };
    const overridden = makeEnv({
      ...base,
      OKTA_TOKEN_AUTH_METHOD: 'client_secret_post',
      AUTH0_TOKEN_AUTH_METHOD: 'client_secret_basic',
    });
    expect(getOidcProviderConfig(overridden, 'okta')?.tokenAuthMethod).toBe('client_secret_post');
    expect(getOidcProviderConfig(overridden, 'auth0')?.tokenAuthMethod).toBe('client_secret_basic');

    const invalid = makeEnv({
      ...base,
      OKTA_TOKEN_AUTH_METHOD: 'private_key_jwt',
      AUTH0_TOKEN_AUTH_METHOD: 'none',
    });
    expect(getOidcProviderConfig(invalid, 'okta')).toBeNull();
    expect(getOidcProviderConfig(invalid, 'auth0')).toBeNull();
  });

  it('reads the Auth0 connection allowlist only for Auth0 and fails closed on malformed values', () => {
    const base = {
      OKTA_ISSUER: 'example.okta.com',
      OKTA_CLIENT_ID: 'id',
      OKTA_CLIENT_SECRET: 'secret',
      AUTH0_ISSUER: 'tenant.auth0.com',
      AUTH0_CLIENT_ID: 'id',
      AUTH0_CLIENT_SECRET: 'secret',
    };
    const allowlisted = makeEnv({
      ...base,
      AUTH0_ALLOWED_CONNECTIONS: ' Auth0, samlp ,google-oauth2',
    });
    expect(getOidcProviderConfig(allowlisted, 'auth0')?.allowedConnections).toEqual([
      'auth0',
      'samlp',
      'google-oauth2',
    ]);
    expect(getOidcProviderConfig(allowlisted, 'okta')?.allowedConnections).toEqual([]);

    for (const value of ['auth0,', ',auth0', 'auth0,,samlp', 'auth0|x', 'Auth 0']) {
      expect(
        getOidcProviderConfig(makeEnv({ ...base, AUTH0_ALLOWED_CONNECTIONS: value }), 'auth0'),
      ).toBeNull();
    }
  });
});

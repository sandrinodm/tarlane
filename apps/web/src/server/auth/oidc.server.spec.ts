import type { Schema } from 'effect';

import { makeTestRuntimeWithLayer } from '@/test/runtime.ts';
import { PublicDns } from '@tarlane/net/effect';
import { Cause, Effect, Exit, Layer, Predicate, Redacted } from 'effect';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { RawJwk } from './jwks.server.ts';
import type { OidcProviderConfig } from './oidc.server.ts';

import { IssuerHttp } from './issuer-http.server.ts';
import { OidcDiscovery } from './oidc-discovery.server.ts';
import {
  createOidcAuthorization as createOidcAuthorizationEffect,
  verifyOidcCallback as verifyOidcCallbackEffect,
} from './oidc.server.ts';

/**
 * JSON-valued test payload dictionary allowing omitted keys via `undefined`.
 */
type JsonBag = Record<string, Schema.Json | undefined>;

/**
 * Extracts a string URL from any `fetch` input.
 */
function requestInputUrl(input: URL | RequestInfo): string {
  if (typeof input === 'string') {
    return input;
  }

  return 'url' in input ? input.url : input.href;
}

/**
 * Serializes an error with its cause chain the way a logger would.
 */
function serializedError(error: Error): string {
  return JSON.stringify({ message: error.message, stack: error.stack, cause: error.cause });
}

/**
 * Dashboard origin used for callback URLs in these tests.
 */
const appUrl = 'https://dashboard.example';

/**
 * Okta-style provider configuration without a trailing issuer slash.
 */
const config: OidcProviderConfig = {
  id: 'okta',
  label: 'Okta',
  issuer: 'https://example.okta.com',
  clientId: 'client-id',
  clientSecret: Redacted.make('client-secret'),
  scopes: ['openid', 'email', 'profile'],
  tokenAuthMethod: 'client_secret_basic',
  allowedConnections: [],
  maxAgeSeconds: 3600,
};

/**
 * Auth0-style provider configuration whose issuer ends with a slash.
 */
const auth0Config: OidcProviderConfig = {
  ...config,
  id: 'auth0',
  label: 'Auth0',
  issuer: 'https://tenant.auth0.com/',
  tokenAuthMethod: 'client_secret_post',
};

/**
 * Callback request carrying an authorization code and the expected state.
 */
const callbackRequest = new Request(
  `${appUrl}/api/auth/okta/callback?code=auth-code&state=state-value`,
);

/**
 * Mutable behavior of the fake identity provider.
 */
type FakeProvider = {
  /**
   * Origin that serves the provider endpoints.
   */
  origin: string;

  /**
   * Issuer reported by discovery metadata.
   */
  metadataIssuer: string;

  /**
   * Advertised token endpoint authentication methods.
   */
  authMethods: Array<string> | undefined;

  /**
   * Extra discovery metadata fields.
   */
  extraMetadata: JsonBag;

  /**
   * Claims signed into the ID token.
   */
  idTokenClaims: JsonBag;

  /**
   * Complete ID token that replaces the signed claims, when set.
   */
  idToken: string | undefined;

  /**
   * Public JWKS served at the JWKS endpoint.
   */
  jwks: { keys: Array<RawJwk> };

  /**
   * Token endpoint status code; a non-200 status returns an OAuth error body.
   */
  tokenStatus: number;

  /**
   * Userinfo response body.
   */
  userInfo: JsonBag;

  /**
   * Recorded requests as `{ url, method, headers, body }`.
   */
  requests: Array<{ url: string; method: string; authorization: string | null; body: string }>;
};

/**
 * Builds a fresh discovery cache over the configured issuer transport.
 */
function freshRuntime() {
  return makeTestRuntimeWithLayer(
    OidcDiscovery.layer.pipe(
      Layer.provideMerge(IssuerHttp.layer([config.issuer, auth0Config.issuer])),
      Layer.provide(
        Layer.succeed(
          PublicDns,
          PublicDns.of({
            resolve: () =>
              Effect.sync(() => {
                throw new Error('DNS must not be invoked');
              }),
          }),
        ),
      ),
    ),
  );
}

let runtime = freshRuntime();

/**
 * Runs an effect and rejects with its first failure, the way a Promise-based call throws.
 */
async function run<A, E>(effect: Effect.Effect<A, E, OidcDiscovery | IssuerHttp>): Promise<A> {
  const exit = await runtime.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }

  throw Cause.squash(exit.cause);
}

/**
 * Starts login for a provider.
 */
function createOidcAuthorization(...args: Parameters<typeof createOidcAuthorizationEffect>) {
  return run(createOidcAuthorizationEffect(...args));
}

/**
 * Verifies a provider callback.
 */
function verifyOidcCallback(...args: Parameters<typeof verifyOidcCallbackEffect>) {
  return run(verifyOidcCallbackEffect(...args));
}

/**
 * Discovers provider metadata through the discovery cache.
 */
function discoverOidcAuthorizationServer(
  providerConfig: OidcProviderConfig,
  options?: { rememberFailure?: boolean },
) {
  return run(OidcDiscovery.use((discovery) => discovery.discover(providerConfig, options)));
}

/**
 * Forgets cached discovery metadata and failures by building a fresh cache.
 */
function resetOidcDiscoveryCache(): void {
  void runtime.dispose();
  runtime = freshRuntime();
}

let provider: FakeProvider;
let signingKey: CryptoKeyPair;
let otherKey: CryptoKeyPair;
let publicJwk: RawJwk;

/**
 * Base64url-encodes JSON or bytes.
 */
function b64u(value: unknown): string {
  const bytes =
    value instanceof ArrayBuffer ? Buffer.from(value) : Buffer.from(JSON.stringify(value));
  return bytes.toString('base64url');
}

/**
 * Generates an RSA signing key pair with WebCrypto.
 */
function generateKeyPair(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
}

/**
 * Signs a compact RS256 JWT.
 */
async function signJwt(
  claims: JsonBag,
  options: { key?: CryptoKey; kid?: string; alg?: string } = {},
): Promise<string> {
  const header = b64u({ alg: options.alg ?? 'RS256', typ: 'JWT', kid: options.kid ?? 'key-1' });
  const signingInput = `${header}.${b64u(claims)}`;
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    options.key ?? signingKey.privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${b64u(signature)}`;
}

/**
 * Builds baseline ID token claims for the configured provider.
 */
function baseClaims(overrides: JsonBag = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: config.issuer,
    aud: config.clientId,
    sub: 'user-subject',
    iat: now,
    auth_time: now - 10,
    exp: now + 300,
    nonce: 'nonce-value',
    email: 'Ada@Example.com',
    email_verified: true,
    name: 'Ada Lovelace',
    ...overrides,
  };
}

/**
 * Serves discovery, JWKS, token and userinfo responses from the fake provider.
 */
function fakeFetch(input: URL | RequestInfo, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  return request.text().then(async (body) => {
    provider.requests.push({
      url: request.url,
      method: request.method,
      authorization: request.headers.get('Authorization'),
      body,
    });
    const url = new URL(request.url);
    if (url.pathname.endsWith('/.well-known/openid-configuration')) {
      const discovery = {
        issuer: provider.metadataIssuer,
        authorization_endpoint: `${provider.origin}/oauth2/v1/authorize`,
        token_endpoint: `${provider.origin}/oauth2/v1/token`,
        userinfo_endpoint: `${provider.origin}/oauth2/v1/userinfo`,
        jwks_uri: `${provider.origin}/oauth2/v1/keys`,
        code_challenge_methods_supported: ['S256'],
      };
      const withAuthMethods =
        provider.authMethods === undefined
          ? discovery
          : { ...discovery, token_endpoint_auth_methods_supported: provider.authMethods };
      return json({ ...withAuthMethods, ...provider.extraMetadata });
    }

    if (url.pathname.endsWith('/keys')) {
      return json(provider.jwks);
    }

    if (url.pathname.endsWith('/token')) {
      if (provider.tokenStatus !== 200) {
        return new Response(
          JSON.stringify({ error: 'invalid_grant', error_description: 'secret-description' }),
          {
            status: provider.tokenStatus,
            headers: { 'Content-Type': 'application/json' },
          },
        );
      }

      return json({
        access_token: 'access-token',
        token_type: 'Bearer',
        id_token: provider.idToken ?? (await signJwt(provider.idTokenClaims)),
      });
    }

    if (url.pathname.endsWith('/userinfo')) {
      return json(provider.userInfo);
    }

    return new Response('not found', { status: 404 });
  });
}

/**
 * Creates a JSON response.
 */
function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * Verifies the standard callback request with the standard state values.
 */
function verify(overrides: Partial<OidcProviderConfig> = {}, request: Request = callbackRequest) {
  return verifyOidcCallback(
    { ...config, ...overrides },
    appUrl,
    request,
    'code-verifier',
    'state-value',
    'nonce-value',
  );
}

/**
 * Returns the error a promise rejects with.
 */
async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (Predicate.isError(error)) {
      return error;
    }

    throw new Error(`expected Error rejection: ${String(error)}`, { cause: error });
  }

  throw new Error('expected the promise to reject');
}

/**
 * Returns the recorded requests whose URL ends with the suffix.
 */
function requestsTo(suffix: string) {
  return provider.requests.filter((request) => request.url.endsWith(suffix));
}

describe('generic OIDC core', () => {
  beforeAll(async () => {
    signingKey = await generateKeyPair();
    otherKey = await generateKeyPair();
    publicJwk = {
      ...(await crypto.subtle.exportKey('jwk', signingKey.publicKey)),
      kid: 'key-1',
      alg: 'RS256',
      use: 'sig',
    };
  });

  beforeEach(() => {
    resetOidcDiscoveryCache();
    provider = {
      origin: 'https://example.okta.com',
      metadataIssuer: config.issuer,
      authMethods: ['client_secret_basic', 'client_secret_post'],
      extraMetadata: {},
      idTokenClaims: baseClaims(),
      idToken: undefined,
      jwks: { keys: [publicJwk] },
      tokenStatus: 200,
      userInfo: { sub: 'user-subject', email: 'ada@example.com', email_verified: true },
      requests: [],
    };
    vi.stubGlobal('fetch', fakeFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('builds an authorization URL with PKCE S256, state, nonce and scopes', async () => {
    const authorization = await createOidcAuthorization(config, appUrl);
    const { searchParams } = authorization.url;

    expect(authorization.url.origin + authorization.url.pathname).toBe(
      'https://example.okta.com/oauth2/v1/authorize',
    );
    expect(searchParams.get('client_id')).toBe('client-id');
    expect(searchParams.get('redirect_uri')).toBe(`${appUrl}/api/auth/okta/callback`);
    expect(searchParams.get('response_type')).toBe('code');
    expect(searchParams.get('scope')).toBe('openid email profile');
    expect(searchParams.get('state')).toBe(authorization.state);
    expect(searchParams.get('nonce')).toBe(authorization.nonce);
    expect(searchParams.get('code_challenge_method')).toBe('S256');
    expect(searchParams.get('code_challenge')).toMatch(/^[\w-]{43}$/u);
  });

  it('sends max_age equal to the configured authentication age', async () => {
    const authorization = await createOidcAuthorization({ ...config, maxAgeSeconds: 1800 }, appUrl);
    expect(authorization.url.searchParams.get('max_age')).toBe('1800');
  });

  it('adds prompt=login only when fresh authentication is forced', async () => {
    expect((await createOidcAuthorization(config, appUrl)).url.searchParams.has('prompt')).toBe(
      false,
    );

    const forced = await createOidcAuthorization(config, appUrl, { forceLogin: true });
    expect(forced.url.searchParams.get('prompt')).toBe('login');
    expect(forced.url.searchParams.get('max_age')).toBe('3600');
  });

  describe('re-authentication', () => {
    it('returns the auth_time and sid claims', async () => {
      const authTime = Math.floor(Date.now() / 1000) - 120;
      provider.idTokenClaims = baseClaims({ auth_time: authTime, sid: 'sid-1' });

      await expect(verify()).resolves.toMatchObject({ authTime, sessionId: 'sid-1' });
    });

    it('rejects an ID token without auth_time', async () => {
      provider.idTokenClaims = baseClaims({ auth_time: undefined });

      await expect(verify()).rejects.toThrow('okta_callback_failed');
    });

    it('rejects an authentication older than max_age', async () => {
      provider.idTokenClaims = baseClaims({
        auth_time: Math.floor(Date.now() / 1000) - 3600 - 120,
      });

      await expect(verify()).rejects.toThrow('okta_callback_failed');
    });

    it('accepts an authentication within max_age plus the clock tolerance', async () => {
      provider.idTokenClaims = baseClaims({ auth_time: Math.floor(Date.now() / 1000) - 3600 + 5 });

      await expect(verify()).resolves.toMatchObject({ subject: 'user-subject' });
    });
  });

  describe('discovery', () => {
    it('caches resolved discovery metadata per isolate', async () => {
      await createOidcAuthorization(config, appUrl);
      await createOidcAuthorization(config, appUrl);

      expect(requestsTo('.well-known/openid-configuration')).toHaveLength(1);
    });

    it('serves cached metadata for one hour and fetches again after that', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        await createOidcAuthorization(config, appUrl);
        vi.setSystemTime(Date.now() + 60 * 60 * 1000 - 1);
        await createOidcAuthorization(config, appUrl);
        expect(requestsTo('.well-known/openid-configuration')).toHaveLength(1);

        vi.setSystemTime(Date.now() + 2);
        await createOidcAuthorization(config, appUrl);
        expect(requestsTo('.well-known/openid-configuration')).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps discovery metadata separate per configured issuer', async () => {
      await createOidcAuthorization(config, appUrl);
      provider.origin = 'https://tenant.auth0.com';
      provider.metadataIssuer = auth0Config.issuer;
      await createOidcAuthorization(auth0Config, appUrl);

      expect(requestsTo('.well-known/openid-configuration')).toHaveLength(2);
    });

    it('does not share a pending discovery between concurrent requests', async () => {
      await Promise.all([
        createOidcAuthorization(config, appUrl),
        createOidcAuthorization(config, appUrl),
      ]);

      expect(requestsTo('.well-known/openid-configuration')).toHaveLength(2);
    });

    it('does not let one failed discovery fail a concurrent request', async () => {
      let discoveryCalls = 0;
      vi.stubGlobal('fetch', (input: URL | RequestInfo, init?: RequestInit) => {
        if (requestInputUrl(input).endsWith('openid-configuration')) {
          discoveryCalls += 1;
          if (discoveryCalls === 1) {
            return Promise.resolve(json({ issuer: 'https://evil.example' }));
          }
        }

        return fakeFetch(input, init);
      });

      const results = await Promise.allSettled([
        createOidcAuthorization(config, appUrl),
        createOidcAuthorization(config, appUrl),
      ]);
      expect(results.map((result) => result.status)).toEqual(['rejected', 'fulfilled']);
    });

    it('does not cache a failed discovery', async () => {
      provider.metadataIssuer = 'https://evil.example';
      await expect(createOidcAuthorization(config, appUrl)).rejects.toThrow('okta_callback_failed');
      provider.metadataIssuer = config.issuer;

      await expect(createOidcAuthorization(config, appUrl)).resolves.toBeDefined();
    });

    describe('failure memory', () => {
      afterEach(() => {
        vi.useRealTimers();
      });

      it('fails repeated calls without a request for 10 seconds when asked to remember failures', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        provider.metadataIssuer = 'https://evil.example';
        await expect(
          discoverOidcAuthorizationServer(config, { rememberFailure: true }),
        ).rejects.toThrow('okta_callback_failed');
        provider.metadataIssuer = config.issuer;

        await expect(
          discoverOidcAuthorizationServer(config, { rememberFailure: true }),
        ).rejects.toThrow('okta_callback_failed');
        expect(requestsTo('.well-known/openid-configuration')).toHaveLength(1);

        vi.setSystemTime(Date.now() + 10_001);
        await expect(
          discoverOidcAuthorizationServer(config, { rememberFailure: true }),
        ).resolves.toBeDefined();
        expect(requestsTo('.well-known/openid-configuration')).toHaveLength(2);
      });

      it('does not remember failures for login flows or other issuers', async () => {
        provider.metadataIssuer = 'https://evil.example';
        await expect(
          discoverOidcAuthorizationServer(config, { rememberFailure: true }),
        ).rejects.toThrow('okta_callback_failed');
        provider.metadataIssuer = config.issuer;

        await expect(createOidcAuthorization(config, appUrl)).resolves.toBeDefined();
        resetOidcDiscoveryCache();
        provider.metadataIssuer = 'https://evil.example';
        await expect(discoverOidcAuthorizationServer(config)).rejects.toThrow(
          'okta_callback_failed',
        );
        provider.metadataIssuer = config.issuer;
        await expect(discoverOidcAuthorizationServer(config)).resolves.toBeDefined();
      });
    });

    it('rejects discovery metadata whose issuer differs from the configured issuer', async () => {
      provider.metadataIssuer = 'https://example.okta.com/';

      await expect(verify()).rejects.toThrow('okta_callback_failed');
    });

    it('rejects at discovery an issuer that only matches after URL normalization', async () => {
      // oauth4webapi compares normalized URLs, so this check is ours alone.
      provider.metadataIssuer = 'https://EXAMPLE.okta.com:443/';

      const error = await rejection(discoverOidcAuthorizationServer(config));
      expect(error).toMatchObject({
        _tag: 'LoginError',
        code: 'okta_callback_failed',
        cause: { name: 'Error', code: null, message: 'issuer_mismatch' },
      });
      expect(requestsTo('/token')).toEqual([]);
    });

    it('bounds discovery, token, JWKS and userinfo requests with a timeout', async () => {
      const timeout = vi.spyOn(AbortSignal, 'timeout');
      provider.idTokenClaims = baseClaims({ email: undefined, email_verified: undefined });

      await verify();

      expect(timeout).toHaveBeenCalledTimes(4);
      expect(timeout).toHaveBeenCalledWith(10_000);
      expect(provider.requests.map((request) => new URL(request.url).pathname)).toEqual([
        '/.well-known/openid-configuration',
        '/oauth2/v1/token',
        '/oauth2/v1/keys',
        '/oauth2/v1/userinfo',
      ]);
    });
  });

  describe('outbound requests', () => {
    it('fetches discovery, token, ID-token JWKS and userinfo without invoking DNS', async () => {
      provider.idTokenClaims = baseClaims({ email: undefined, email_verified: undefined });
      await expect(verify()).resolves.toMatchObject({ email: 'ada@example.com' });
      expect(provider.requests.map((request) => new URL(request.url).pathname)).toEqual([
        '/.well-known/openid-configuration',
        '/oauth2/v1/token',
        '/oauth2/v1/keys',
        '/oauth2/v1/userinfo',
      ]);
    });

    it.each([
      'jwks_uri',
      'token_endpoint',
      'userinfo_endpoint',
      'end_session_endpoint',
      'authorization_endpoint',
    ])('refuses discovery metadata with %s on another configured issuer host', async (endpoint) => {
      provider.extraMetadata = { [endpoint]: 'https://tenant.auth0.com/steal' };
      await expect(createOidcAuthorization(config, appUrl)).rejects.toThrow('okta_callback_failed');
      expect(provider.requests).toHaveLength(1);
      expect(requestsTo('/token')).toEqual([]);
    });

    it('refuses a provider host that does not resolve to public addresses, without any request', async () => {
      const unlisted = { ...config, issuer: 'https://unlisted.okta.com' };
      const error = await rejection(createOidcAuthorization(unlisted, appUrl));
      expect(error).toMatchObject({ _tag: 'LoginError', code: 'okta_callback_failed' });
      expect(JSON.stringify((error as { cause?: unknown }).cause)).toContain(
        'not on a configured HTTPS issuer host',
      );
      expect(provider.requests).toEqual([]);
    });

    it('never follows a redirect from the token endpoint, so the client secret goes to one host only', async () => {
      const seen: Array<string> = [];
      vi.stubGlobal('fetch', (input: URL | RequestInfo, init?: RequestInit) => {
        const target = requestInputUrl(input);
        seen.push(target);
        if (target.endsWith('/token')) {
          return Promise.resolve(
            new Response(null, {
              status: 302,
              headers: { Location: 'https://evil.example/steal' },
            }),
          );
        }

        return fakeFetch(input, init);
      });

      await expect(verify()).rejects.toThrow('okta_callback_failed');

      expect(seen.filter((url) => url.endsWith('/token'))).toHaveLength(1);
      expect(seen.some((url) => url.includes('evil.example'))).toBe(false);
    });

    it('sends every request with redirect handling set to manual', async () => {
      const redirects: Array<RequestInit['redirect']> = [];
      vi.stubGlobal('fetch', (input: URL | RequestInfo, init?: RequestInit) => {
        redirects.push(init?.redirect);

        return fakeFetch(input, init);
      });

      await verify();

      expect(redirects.length).toBeGreaterThanOrEqual(3);
      expect(new Set(redirects)).toEqual(new Set(['manual']));
    });
  });

  describe('token endpoint authentication', () => {
    it('sends the client secret with client_secret_basic and the PKCE verifier', async () => {
      await expect(verify()).resolves.toEqual({
        subject: 'user-subject',
        email: 'ada@example.com',
        name: 'Ada Lovelace',
        sessionId: null,
        authTime: expect.any(Number),
      });

      const tokenRequest = requestsTo('/token')[0];
      expect(tokenRequest?.authorization).toBe(
        `Basic ${Buffer.from('client%2Did:client%2Dsecret').toString('base64')}`,
      );
      const body = new URLSearchParams(tokenRequest?.body);
      expect(body.get('code_verifier')).toBe('code-verifier');
      expect(body.get('code')).toBe('auth-code');
      expect(body.get('redirect_uri')).toBe(`${appUrl}/api/auth/okta/callback`);
      expect(body.has('client_secret')).toBe(false);
      expect(requestsTo('/userinfo')).toHaveLength(0);
    });

    it('sends the client secret in the body with client_secret_post', async () => {
      await expect(verify({ tokenAuthMethod: 'client_secret_post' })).resolves.toMatchObject({
        email: 'ada@example.com',
      });

      const tokenRequest = requestsTo('/token')[0];
      expect(tokenRequest?.authorization).toBeNull();
      expect(new URLSearchParams(tokenRequest?.body).get('client_secret')).toBe('client-secret');
    });

    it('fails with a clear error when discovery does not list the configured method', async () => {
      provider.authMethods = ['client_secret_post'];

      const error = await rejection(verify());
      expect(error.message).toBe('okta_callback_failed');
      expect(error.cause).toMatchObject({
        message: 'token_auth_method_unsupported: client_secret_basic',
      });
      expect(requestsTo('/token')).toHaveLength(0);
    });

    it('fails at login start when the configured method is not listed', async () => {
      provider.authMethods = ['private_key_jwt'];

      await expect(createOidcAuthorization(config, appUrl)).rejects.toThrow('okta_callback_failed');
    });

    it('uses the configured method when discovery lists no methods', async () => {
      provider.authMethods = undefined;

      await expect(verify({ tokenAuthMethod: 'client_secret_post' })).resolves.toBeDefined();
    });
  });

  describe('iD token signature', () => {
    it('fetches the JWKS and accepts a validly signed token', async () => {
      await expect(verify()).resolves.toMatchObject({ subject: 'user-subject' });

      expect(requestsTo('/keys')).toHaveLength(1);
    });

    it('rejects a token signed with a key that is not in the JWKS', async () => {
      provider.idToken = await signJwt(baseClaims(), { key: otherKey.privateKey });

      await expect(verify()).rejects.toThrow('okta_callback_failed');
    });

    it('rejects a token whose key id is not in the JWKS', async () => {
      provider.idToken = await signJwt(baseClaims(), { kid: 'unknown-key' });

      await expect(verify()).rejects.toThrow('okta_callback_failed');
    });

    it('rejects a token with a tampered payload', async () => {
      const [header, , signature] = (await signJwt(baseClaims())).split('.');
      provider.idToken = `${header}.${b64u(baseClaims({ sub: 'someone-else' }))}.${signature}`;

      await expect(verify()).rejects.toThrow('okta_callback_failed');
    });

    it('rejects an HS256 token with a clear error even if the provider advertises it', async () => {
      provider.extraMetadata = { id_token_signing_alg_values_supported: ['HS256'] };
      const signingInput = `${b64u({ alg: 'HS256', typ: 'JWT' })}.${b64u(baseClaims())}`;
      provider.idToken = `${signingInput}.${b64u(new TextEncoder().encode('fake-hmac').buffer)}`;

      const error = await rejection(verify());
      expect(error.message).toBe('okta_callback_failed');
      expect(error.cause).toMatchObject({ message: 'id_token_alg_not_asymmetric' });
      expect(requestsTo('/keys')).toHaveLength(0);
    });

    it('rejects an unsigned token', async () => {
      provider.extraMetadata = { id_token_signing_alg_values_supported: ['none'] };
      provider.idToken = `${b64u({ alg: 'none', typ: 'JWT' })}.${b64u(baseClaims())}.`;

      await expect(verify()).rejects.toThrow('okta_callback_failed');
    });

    it('rejects providers without a JWKS endpoint', async () => {
      provider.extraMetadata = { jwks_uri: undefined };

      await expect(verify()).rejects.toThrow('okta_callback_failed');
    });
  });

  describe('iD token claims', () => {
    it('accepts the Auth0 issuer with its trailing slash only when it matches exactly', async () => {
      provider.origin = 'https://tenant.auth0.com';
      provider.metadataIssuer = auth0Config.issuer;
      provider.idTokenClaims = baseClaims({ iss: auth0Config.issuer });

      await expect(verify(auth0Config)).resolves.toMatchObject({ subject: 'user-subject' });
      expect(provider.requests[0]?.url).toBe(
        'https://tenant.auth0.com/.well-known/openid-configuration',
      );
    });

    it('rejects an Auth0 ID token whose issuer lacks the trailing slash', async () => {
      provider.origin = 'https://tenant.auth0.com';
      provider.metadataIssuer = auth0Config.issuer;
      provider.idTokenClaims = baseClaims({ iss: 'https://tenant.auth0.com' });

      await expect(verify(auth0Config)).rejects.toThrow('auth0_callback_failed');
    });

    it('rejects an ID token issuer that differs from the configured issuer even when discovery reported it', async () => {
      // Discovery that let a normalized-equal issuer through: the library then accepts `iss` equal
      // to the metadata issuer, and only the exact comparison with the configured issuer refuses it.
      const looseIssuer = 'https://example.okta.com/';
      const metadata = {
        issuer: looseIssuer,
        authorization_endpoint: `${provider.origin}/oauth2/v1/authorize`,
        token_endpoint: `${provider.origin}/oauth2/v1/token`,
        userinfo_endpoint: `${provider.origin}/oauth2/v1/userinfo`,
        jwks_uri: `${provider.origin}/oauth2/v1/keys`,
      };
      provider.idTokenClaims = baseClaims({ iss: looseIssuer });
      const loose = makeTestRuntimeWithLayer(
        Layer.succeed(
          OidcDiscovery,
          OidcDiscovery.of({
            discover: () => Effect.succeed(metadata),
            discoverGoogle: Effect.die(new Error('unexpected discoverGoogle call')),
          }),
        ).pipe(Layer.provideMerge(IssuerHttp.layer([config.issuer, auth0Config.issuer]))),
      );
      const exit = await loose.runPromiseExit(
        verifyOidcCallbackEffect(
          config,
          appUrl,
          callbackRequest,
          'code-verifier',
          'state-value',
          'nonce-value',
        ),
      );
      await loose.dispose();

      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
        _tag: 'LoginError',
        code: 'okta_invalid_id_token',
      });
      expect(requestsTo('/token')).toHaveLength(1);
    });

    it('rejects an ID token with a different issuer', async () => {
      provider.idTokenClaims = baseClaims({ iss: 'https://other.example' });

      await expect(verify()).rejects.toThrow('okta_callback_failed');
    });

    it('rejects an ID token with a different audience', async () => {
      provider.idTokenClaims = baseClaims({ aud: 'someone-else' });

      await expect(verify()).rejects.toThrow('okta_callback_failed');
    });

    it('accepts a single-element audience array', async () => {
      provider.idTokenClaims = baseClaims({ aud: ['client-id'] });

      await expect(verify()).resolves.toMatchObject({ subject: 'user-subject' });
    });

    it('rejects several audiences without an authorized party', async () => {
      provider.idTokenClaims = baseClaims({ aud: ['client-id', 'other-client'] });

      await expect(verify()).rejects.toThrow('okta_callback_failed');
    });

    it('accepts several audiences with this client as authorized party', async () => {
      provider.idTokenClaims = baseClaims({ aud: ['client-id', 'other-client'], azp: 'client-id' });

      await expect(verify()).resolves.toMatchObject({ subject: 'user-subject' });
    });

    it('rejects several audiences with another authorized party', async () => {
      provider.idTokenClaims = baseClaims({
        aud: ['client-id', 'other-client'],
        azp: 'other-client',
      });

      await expect(verify()).rejects.toThrow('okta_callback_failed');
    });

    it('rejects an expired ID token', async () => {
      provider.idTokenClaims = baseClaims({ exp: Math.floor(Date.now() / 1000) - 3600 });

      await expect(verify()).rejects.toThrow('okta_callback_failed');
    });

    it('rejects a nonce mismatch', async () => {
      provider.idTokenClaims = baseClaims({ nonce: 'other-nonce' });

      await expect(verify()).rejects.toThrow('okta_callback_failed');
    });

    it('uses the preferred_username claim when no name claim exists', async () => {
      provider.idTokenClaims = baseClaims({ name: undefined, preferred_username: 'ada' });

      await expect(verify()).resolves.toMatchObject({ name: 'ada' });
    });
  });

  describe('callback parameters', () => {
    it('rejects an authorization error response without calling the token endpoint', async () => {
      const request = new Request(
        `${appUrl}/api/auth/okta/callback?error=access_denied&state=state-value`,
      );
      await expect(verify({}, request)).rejects.toThrow('okta_callback_failed');
      expect(requestsTo('/token')).toHaveLength(0);
    });

    it('rejects an iss response parameter that differs from the issuer (RFC 9207)', async () => {
      const request = new Request(
        `${callbackRequest.url}&iss=${encodeURIComponent('https://evil.example')}`,
      );
      await expect(verify({}, request)).rejects.toThrow('okta_callback_failed');
      expect(requestsTo('/token')).toHaveLength(0);
    });

    it('accepts a matching iss response parameter', async () => {
      const request = new Request(
        `${callbackRequest.url}&iss=${encodeURIComponent(config.issuer)}`,
      );
      await expect(verify({}, request)).resolves.toMatchObject({ subject: 'user-subject' });
    });

    it('requires the iss response parameter when the provider announces support', async () => {
      provider.extraMetadata = { authorization_response_iss_parameter_supported: true };

      await expect(verify()).rejects.toThrow('okta_callback_failed');
      expect(requestsTo('/token')).toHaveLength(0);
    });

    it('rejects a state mismatch', async () => {
      const request = new Request(
        `${appUrl}/api/auth/okta/callback?code=auth-code&state=other-state`,
      );
      await expect(verify({}, request)).rejects.toThrow('okta_callback_failed');
    });
  });

  describe('email', () => {
    it('rejects an unverified email address with a dedicated reason', async () => {
      provider.idTokenClaims = baseClaims({ email_verified: false });

      const error = await rejection(verify());
      expect(error).toMatchObject({ _tag: 'LoginRejected' });
      expect(error).toMatchObject({ reason: 'email_not_verified' });
    });

    it('reads the email from userinfo when the ID token lacks email claims', async () => {
      provider.idTokenClaims = baseClaims({ email: undefined, email_verified: undefined });
      provider.userInfo = {
        sub: 'user-subject',
        email: 'Ada@Example.com',
        email_verified: true,
        name: 'Ignored',
      };

      await expect(verify()).resolves.toEqual({
        subject: 'user-subject',
        email: 'ada@example.com',
        name: 'Ada Lovelace',
        sessionId: null,
        authTime: expect.any(Number),
      });

      expect(requestsTo('/userinfo')[0]?.authorization).toBe('Bearer access-token');
    });

    it('falls back to userinfo when the ID token has an email but no email_verified claim', async () => {
      provider.idTokenClaims = baseClaims({ email: 'ada@example.com', email_verified: undefined });
      provider.userInfo = { sub: 'user-subject', email: 'ada@example.com', email_verified: true };

      await expect(verify()).resolves.toMatchObject({ email: 'ada@example.com' });
      expect(requestsTo('/userinfo')).toHaveLength(1);
    });

    it('rejects when userinfo does not verify an email missing email_verified in the ID token', async () => {
      provider.idTokenClaims = baseClaims({ email: 'ada@example.com', email_verified: undefined });
      provider.userInfo = { sub: 'user-subject', email: 'ada@example.com' };

      await expect(rejection(verify())).resolves.toMatchObject({ reason: 'email_not_verified' });
    });

    it('rejects a missing email when the provider has no userinfo endpoint', async () => {
      provider.idTokenClaims = baseClaims({ email: undefined, email_verified: undefined });
      provider.extraMetadata = { userinfo_endpoint: undefined };

      await expect(rejection(verify())).resolves.toMatchObject({ reason: 'email_not_verified' });
    });

    it('rejects userinfo whose subject differs from the ID token subject', async () => {
      provider.idTokenClaims = baseClaims({ email: undefined, email_verified: undefined });
      provider.userInfo = { sub: 'someone-else', email: 'ada@example.com', email_verified: true };

      await expect(verify()).rejects.toThrow('okta_userinfo_failed');
    });

    it('rejects unverified email from userinfo', async () => {
      provider.idTokenClaims = baseClaims({ email: undefined, email_verified: undefined });
      provider.userInfo = { sub: 'user-subject', email: 'ada@example.com', email_verified: false };

      await expect(rejection(verify())).resolves.toMatchObject({ reason: 'email_not_verified' });
    });
  });

  describe('connection allowlist', () => {
    const allowed = ['auth0', 'samlp'];

    it('allows every connection when no allowlist is configured', async () => {
      provider.idTokenClaims = baseClaims({ sub: 'google-oauth2|123' });

      await expect(verify()).resolves.toMatchObject({ subject: 'google-oauth2|123' });
    });

    it.each(['auth0|abc', 'samlp|corp|ada', 'AUTH0|abc'])('allows the subject %s', async (sub) => {
      provider.idTokenClaims = baseClaims({ sub });

      await expect(verify({ allowedConnections: allowed })).resolves.toMatchObject({
        subject: sub,
      });
    });

    it.each(['google-oauth2|123', 'waad|abc', 'no-separator', '|abc', 'auth0x|abc'])(
      'rejects the subject %s with a dedicated reason',
      async (sub) => {
        provider.idTokenClaims = baseClaims({ sub, email: undefined, email_verified: undefined });

        const error = await rejection(verify({ allowedConnections: allowed }));
        expect(error).toMatchObject({ _tag: 'LoginRejected' });
        expect(error).toMatchObject({ reason: 'connection_not_allowed' });
        expect(requestsTo('/userinfo')).toHaveLength(0);
      },
    );
  });

  describe('error causes', () => {
    /**
     * Values that must never appear in a logged error.
     */
    const secrets = [
      'secret-subject',
      'secret@example.com',
      'secret-description',
      'access-token',
      'client-secret',
    ];

    it('keeps claims out of the cause of an ID token validation failure', async () => {
      provider.idTokenClaims = baseClaims({
        aud: 'someone-else',
        sub: 'secret-subject',
        email: 'secret@example.com',
      });

      const error = await rejection(verify());
      expect(Predicate.isObject(error.cause) ? Object.keys(error.cause).toSorted() : []).toEqual([
        'code',
        'message',
        'name',
      ]);
      const output = serializedError(error);
      for (const secret of secrets) {
        expect(output).not.toContain(secret);
      }

      expect(output).not.toContain('eyJ');
    });

    it('keeps the token response body out of the cause of a token endpoint error', async () => {
      provider.tokenStatus = 400;

      const error = await rejection(verify());
      expect(error.message).toBe('okta_callback_failed');
      expect(Predicate.isObject(error.cause) ? Object.keys(error.cause).toSorted() : []).toEqual([
        'code',
        'message',
        'name',
      ]);
      expect(serializedError(error)).not.toContain('secret-description');
    });

    it('keeps claims out of the cause of a userinfo failure', async () => {
      provider.idTokenClaims = baseClaims({ email: undefined, email_verified: undefined });
      provider.userInfo = {
        sub: 'secret-subject',
        email: 'secret@example.com',
        email_verified: true,
      };

      const error = await rejection(verify());
      expect(error.message).toBe('okta_userinfo_failed');
      const output = serializedError(error);
      expect(output).not.toContain('secret-subject');
      expect(output).not.toContain('secret@example.com');
    });

    it('keeps the cause of a signature failure free of token values', async () => {
      provider.idToken = await signJwt(baseClaims({ sub: 'secret-subject' }), {
        key: otherKey.privateKey,
      });

      const error = await rejection(verify());
      const output = serializedError(error);
      expect(output).not.toContain('secret-subject');
      expect(output).not.toContain(provider.idToken);
    });
  });
});

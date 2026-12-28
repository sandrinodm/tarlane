import type { Schema } from 'effect';
import type * as oauth from 'oauth4webapi';

import { runRaw, testEnv } from '@/test/runtime.ts';
import { Effect, Layer, Predicate } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { Env } from '../env.server.ts';

import { WebConfig } from '../runtime/config.server.ts';
import {
  createGoogleAuthorization as createGoogleAuthorizationEffect,
  verifyGoogleCallback as verifyGoogleCallbackEffect,
} from './google.server.ts';
import { IssuerHttp } from './issuer-http.server.ts';
import { OidcDiscovery } from './oidc-discovery.server.ts';

/**
 * Google's callback URL with a code and state, as the browser returns it to the dashboard.
 */
const callbackUrlWithCode =
  'https://dashboard.example/api/auth/google/callback?code=authorization-code&state=state-value';

/**
 * Builds the layer Google OAuth helpers need (WebConfig plus an isolated discovery cache).
 */
function googleLayer(env: Env) {
  return Layer.mergeAll(
    WebConfig.layerFromEnv({ ...testEnv, ...env }),
    OidcDiscovery.layer.pipe(Layer.provide(IssuerHttp.layer([]))),
  );
}

/**
 * Runs the authorization step against the configuration an environment yields.
 */
function createGoogleAuthorization(env: Env) {
  return runRaw(createGoogleAuthorizationEffect(), googleLayer(env));
}

/**
 * Runs the callback verification against the configuration an environment yields.
 */
function verifyGoogleCallback(
  env: Env,
  request: Request,
  codeVerifier: string,
  expectedState: string,
  expectedNonce: string,
) {
  return runRaw(
    verifyGoogleCallbackEffect(request, codeVerifier, expectedState, expectedNonce),
    googleLayer(env),
  );
}

const noopClientAuth: oauth.ClientAuth = () => undefined;

const oauthMocks = vi.hoisted(() => ({
  authorizationCodeGrantRequest: vi.fn<typeof oauth.authorizationCodeGrantRequest>(),
  calculatePKCECodeChallenge: vi.fn<typeof oauth.calculatePKCECodeChallenge>(),
  ClientSecretPost: vi.fn<typeof oauth.ClientSecretPost>(),
  discoveryRequest: vi.fn<typeof oauth.discoveryRequest>(),
  generateRandomCodeVerifier: vi.fn<typeof oauth.generateRandomCodeVerifier>(),
  generateRandomNonce: vi.fn<typeof oauth.generateRandomNonce>(),
  generateRandomState: vi.fn<typeof oauth.generateRandomState>(),
  getValidatedIdTokenClaims:
    vi.fn<
      (
        ...args: Parameters<typeof oauth.getValidatedIdTokenClaims>
      ) => Readonly<Record<string, Schema.Json | undefined>> | undefined
    >(),
  processAuthorizationCodeResponse: vi.fn<typeof oauth.processAuthorizationCodeResponse>(),
  processDiscoveryResponse: vi.fn<typeof oauth.processDiscoveryResponse>(),
  validateApplicationLevelSignature: vi.fn<typeof oauth.validateApplicationLevelSignature>(),
  validateAuthResponse: vi.fn<typeof oauth.validateAuthResponse>(),
}));

vi.mock('oauth4webapi', () => ({
  authorizationCodeGrantRequest: oauthMocks.authorizationCodeGrantRequest,
  calculatePKCECodeChallenge: oauthMocks.calculatePKCECodeChallenge,
  ClientSecretPost: oauthMocks.ClientSecretPost,
  discoveryRequest: oauthMocks.discoveryRequest,
  generateRandomCodeVerifier: oauthMocks.generateRandomCodeVerifier,
  generateRandomNonce: oauthMocks.generateRandomNonce,
  generateRandomState: oauthMocks.generateRandomState,
  getValidatedIdTokenClaims: oauthMocks.getValidatedIdTokenClaims,
  processAuthorizationCodeResponse: oauthMocks.processAuthorizationCodeResponse,
  processDiscoveryResponse: oauthMocks.processDiscoveryResponse,
  validateApplicationLevelSignature: oauthMocks.validateApplicationLevelSignature,
  validateAuthResponse: oauthMocks.validateAuthResponse,
}));

describe('Google OAuth server', () => {
  const authorizationServer: oauth.AuthorizationServer = {
    issuer: 'https://accounts.google.com',
    authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
    token_endpoint: 'https://oauth2.googleapis.com/token',
    code_challenge_methods_supported: ['plain', 'S256'],
  };
  const clientAuth = noopClientAuth;
  const env: Env = {
    ...testEnv,
    APP_PUBLIC_URL: 'https://dashboard.example',
    GOOGLE_CLIENT_ID: 'google-client-id',
    GOOGLE_CLIENT_SECRET: 'google-client-secret',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    oauthMocks.discoveryRequest.mockResolvedValue(new Response('{}'));
    oauthMocks.processDiscoveryResponse.mockResolvedValue(authorizationServer);
    oauthMocks.generateRandomState.mockReturnValue('state-value');
    oauthMocks.generateRandomCodeVerifier.mockReturnValue('code-verifier-value');
    oauthMocks.generateRandomNonce.mockReturnValue('nonce-value');
    oauthMocks.calculatePKCECodeChallenge.mockResolvedValue('code-challenge-value');
    oauthMocks.ClientSecretPost.mockReturnValue(clientAuth);
    oauthMocks.validateApplicationLevelSignature.mockResolvedValue(undefined);
  });

  it('adds an S256 PKCE challenge to the Google authorization URL', async () => {
    const authorization = await createGoogleAuthorization(env);

    expect(oauthMocks.calculatePKCECodeChallenge).toHaveBeenCalledWith('code-verifier-value');
    expect(authorization).toMatchObject({
      state: 'state-value',
      codeVerifier: 'code-verifier-value',
      nonce: 'nonce-value',
    });
    expect(
      authorization.url.toString().startsWith('https://accounts.google.com/o/oauth2/v2/auth?'),
    ).toBe(true);
    expect(authorization.url.searchParams.get('client_id')).toBe('google-client-id');
    expect(authorization.url.searchParams.get('redirect_uri')).toBe(
      'https://dashboard.example/api/auth/google/callback',
    );
    expect(authorization.url.searchParams.get('response_type')).toBe('code');
    expect(authorization.url.searchParams.get('scope')).toBe('openid email profile');
    expect(authorization.url.searchParams.get('state')).toBe('state-value');
    expect(authorization.url.searchParams.get('nonce')).toBe('nonce-value');
    expect(authorization.url.searchParams.get('code_challenge')).toBe('code-challenge-value');
    expect(authorization.url.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('sends the stored PKCE verifier when exchanging a Google authorization code', async () => {
    const callbackParameters = new URLSearchParams({ code: 'authorization-code' });
    const tokenResponse = {
      access_token: 'access-token',
      id_token: 'id-token',
      token_type: 'bearer',
    } satisfies oauth.TokenEndpointResponse;
    oauthMocks.validateAuthResponse.mockReturnValue(callbackParameters);
    oauthMocks.authorizationCodeGrantRequest.mockResolvedValue(new Response('{}'));
    oauthMocks.processAuthorizationCodeResponse.mockResolvedValue(tokenResponse);
    oauthMocks.getValidatedIdTokenClaims.mockReturnValue({
      sub: 'google-subject',
      email: 'User@Example.com',
      email_verified: true,
      hd: 'example.com',
      nonce: 'nonce-value',
      name: 'Ada Lovelace',
    });

    await expect(
      verifyGoogleCallback(
        env,
        new Request(callbackUrlWithCode),
        'code-verifier-value',
        'state-value',
        'nonce-value',
      ),
    ).resolves.toEqual({
      provider: 'google',
      subject: 'google-subject',
      email: 'user@example.com',
      hostedDomain: 'example.com',
      name: 'Ada Lovelace',
    });

    expect(oauthMocks.authorizationCodeGrantRequest).toHaveBeenCalledTimes(1);
    const [as, client, auth, params, redirectUri, codeVerifier] =
      oauthMocks.authorizationCodeGrantRequest.mock.calls[0] ?? [];
    expect(as).toBe(authorizationServer);
    expect(client).toEqual({ client_id: 'google-client-id' });
    expect(auth).toBe(clientAuth);
    expect(params).toBe(callbackParameters);
    expect(redirectUri).toBe('https://dashboard.example/api/auth/google/callback');
    expect(codeVerifier).toBe('code-verifier-value');
  });

  it('validates the ID token signature against the Google JWKS with a request timeout', async () => {
    const tokenEndpointResponse = new Response('{}');
    oauthMocks.validateAuthResponse.mockReturnValue(
      new URLSearchParams({ code: 'authorization-code' }),
    );
    oauthMocks.authorizationCodeGrantRequest.mockResolvedValue(tokenEndpointResponse);
    oauthMocks.processAuthorizationCodeResponse.mockResolvedValue({
      access_token: 'a',
      token_type: 'bearer',
    });
    oauthMocks.getValidatedIdTokenClaims.mockReturnValue({
      sub: 'google-subject',
      email: 'user@gmail.com',
      email_verified: true,
      nonce: 'nonce-value',
    });

    await verifyGoogleCallback(
      env,
      new Request(callbackUrlWithCode),
      'code-verifier-value',
      'state-value',
      'nonce-value',
    );

    expect(oauthMocks.validateApplicationLevelSignature).toHaveBeenCalledWith(
      authorizationServer,
      tokenEndpointResponse,
      { signal: expect.any(AbortSignal) },
    );
    expect(oauthMocks.authorizationCodeGrantRequest.mock.calls[0]?.[6]).toEqual({
      signal: expect.any(AbortSignal),
    });
    expect(oauthMocks.discoveryRequest.mock.calls[0]?.[1]).toEqual({
      signal: expect.any(AbortSignal),
    });
  });

  it('rejects an ID token whose signature does not validate, without leaking the failure details', async () => {
    oauthMocks.validateAuthResponse.mockReturnValue(
      new URLSearchParams({ code: 'authorization-code' }),
    );
    oauthMocks.authorizationCodeGrantRequest.mockResolvedValue(new Response('{}'));
    oauthMocks.processAuthorizationCodeResponse.mockResolvedValue({
      access_token: 'a',
      token_type: 'bearer',
    });
    oauthMocks.validateApplicationLevelSignature.mockRejectedValue(
      Object.assign(new Error('JWT signature verification failed'), {
        cause: { jwt: 'secret-jwt', sub: 'secret-sub' },
      }),
    );

    const error = await verifyGoogleCallback(
      env,
      new Request(callbackUrlWithCode),
      'code-verifier-value',
      'state-value',
      'nonce-value',
    ).catch((error_: unknown) => error_);
    expect(error).toMatchObject({ message: 'google_callback_failed' });
    const cause = Predicate.isObject(error) && 'cause' in error ? error.cause : undefined;
    expect(JSON.stringify(cause)).not.toContain('secret');
    expect(oauthMocks.getValidatedIdTokenClaims).not.toHaveBeenCalled();
  });

  it('rejects verified non-Gmail Google accounts without a hosted domain claim', async () => {
    const callbackParameters = new URLSearchParams({ code: 'authorization-code' });
    const tokenResponse = {
      access_token: 'access-token',
      id_token: 'id-token',
      token_type: 'bearer',
    } satisfies oauth.TokenEndpointResponse;
    oauthMocks.validateAuthResponse.mockReturnValue(callbackParameters);
    oauthMocks.authorizationCodeGrantRequest.mockResolvedValue(new Response('{}'));
    oauthMocks.processAuthorizationCodeResponse.mockResolvedValue(tokenResponse);
    oauthMocks.getValidatedIdTokenClaims.mockReturnValue({
      sub: 'google-subject',
      email: 'user@example.com',
      email_verified: true,
      nonce: 'nonce-value',
      name: 'Ada Lovelace',
    });

    await expect(
      verifyGoogleCallback(
        env,
        new Request(callbackUrlWithCode),
        'code-verifier-value',
        'state-value',
        'nonce-value',
      ),
    ).rejects.toThrow('google_email_not_authoritative');
  });

  it('accepts Gmail accounts without a hosted domain claim', async () => {
    const callbackParameters = new URLSearchParams({ code: 'authorization-code' });
    const tokenResponse = {
      access_token: 'access-token',
      id_token: 'id-token',
      token_type: 'bearer',
    } satisfies oauth.TokenEndpointResponse;
    oauthMocks.validateAuthResponse.mockReturnValue(callbackParameters);
    oauthMocks.authorizationCodeGrantRequest.mockResolvedValue(new Response('{}'));
    oauthMocks.processAuthorizationCodeResponse.mockResolvedValue(tokenResponse);
    oauthMocks.getValidatedIdTokenClaims.mockReturnValue({
      sub: 'google-subject',
      email: 'User@Gmail.com',
      email_verified: true,
      nonce: 'nonce-value',
      name: 'Ada Lovelace',
    });

    await expect(
      verifyGoogleCallback(
        env,
        new Request(callbackUrlWithCode),
        'code-verifier-value',
        'state-value',
        'nonce-value',
      ),
    ).resolves.toMatchObject({
      email: 'user@gmail.com',
      hostedDomain: null,
    });
  });

  it.each([
    ['an unverified email', { email_verified: false }],
    ['a nonce that differs from the expected one', { nonce: 'other-nonce' }],
    ['a missing email', { email: undefined }],
    ['a missing subject', { sub: undefined }],
  ])('rejects an ID token with %s as an invalid token', async (_name, override) => {
    oauthMocks.validateAuthResponse.mockReturnValue(
      new URLSearchParams({ code: 'authorization-code' }),
    );
    oauthMocks.authorizationCodeGrantRequest.mockResolvedValue(new Response('{}'));
    oauthMocks.processAuthorizationCodeResponse.mockResolvedValue({
      access_token: 'a',
      token_type: 'bearer',
    });
    oauthMocks.getValidatedIdTokenClaims.mockReturnValue({
      sub: 'google-subject',
      email: 'user@gmail.com',
      email_verified: true,
      nonce: 'nonce-value',
      ...override,
    });

    await expect(
      verifyGoogleCallback(
        env,
        new Request(callbackUrlWithCode),
        'code-verifier-value',
        'state-value',
        'nonce-value',
      ),
    ).rejects.toMatchObject({
      _tag: 'LoginError',
      provider: 'google',
      code: 'google_invalid_id_token',
    });
  });

  it('sends the client secret to Google only as the token endpoint client authentication', async () => {
    oauthMocks.validateAuthResponse.mockReturnValue(
      new URLSearchParams({ code: 'authorization-code' }),
    );
    oauthMocks.authorizationCodeGrantRequest.mockResolvedValue(new Response('{}'));
    oauthMocks.processAuthorizationCodeResponse.mockResolvedValue({
      access_token: 'a',
      token_type: 'bearer',
    });
    oauthMocks.getValidatedIdTokenClaims.mockReturnValue({
      sub: 'google-subject',
      email: 'user@gmail.com',
      email_verified: true,
      nonce: 'nonce-value',
    });

    await verifyGoogleCallback(
      env,
      new Request(callbackUrlWithCode),
      'code-verifier-value',
      'state-value',
      'nonce-value',
    );

    expect(oauthMocks.ClientSecretPost).toHaveBeenCalledWith('google-client-secret');
    expect(JSON.stringify(oauthMocks.validateAuthResponse.mock.calls)).not.toContain(
      'google-client-secret',
    );
  });

  it('caches Google discovery metadata and backs off after a failed discovery', async () => {
    await runRaw(
      Effect.gen(function* () {
        yield* createGoogleAuthorizationEffect();
        yield* createGoogleAuthorizationEffect();
      }),
      googleLayer(env),
    );
    expect(oauthMocks.discoveryRequest).toHaveBeenCalledTimes(1);

    oauthMocks.discoveryRequest.mockReset();
    oauthMocks.discoveryRequest.mockRejectedValue(new Error('network down'));
    await runRaw(
      Effect.gen(function* () {
        const first = yield* Effect.flip(createGoogleAuthorizationEffect());
        const second = yield* Effect.flip(createGoogleAuthorizationEffect());
        expect(first.code).toBe('google_callback_failed');
        expect(second.code).toBe('google_callback_failed');
      }),
      googleLayer(env),
    );
    expect(oauthMocks.discoveryRequest).toHaveBeenCalledTimes(1);
  });
});

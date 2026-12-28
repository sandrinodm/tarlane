import type * as oauth from 'oauth4webapi';

import { runRaw, testEnv } from '@/test/runtime.ts';
import { it as effectIt } from '@effect/vitest';
import { layerHttpClient } from '@tarlane/net/client';
import { Effect, Fiber, Layer, Predicate } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { Env } from '../env.server.ts';

import { WebConfig } from '../runtime/config.server.ts';
import {
  createGitHubAuthorization as createGitHubAuthorizationEffect,
  verifyGitHubCallback as verifyGitHubCallbackEffect,
} from './github.server.ts';

/**
 * Default GitHub test environment.
 */
const githubTestEnv: Env = {
  ...testEnv,
  APP_PUBLIC_URL: 'https://dashboard.example',
  GITHUB_CLIENT_ID: 'github-client-id',
  GITHUB_CLIENT_SECRET: 'github-client-secret',
};

/**
 * Runs the authorization step against the configuration an environment yields.
 */
function createGitHubAuthorization(env: Env) {
  return runRaw(createGitHubAuthorizationEffect(), WebConfig.layerFromEnv({ ...testEnv, ...env }));
}

/**
 * Runs the callback verification against the configuration an environment yields.
 */
function verifyGitHubCallback(
  env: Env,
  request: Request,
  codeVerifier: string,
  expectedState: string,
) {
  return runRaw(
    verifyGitHubCallbackEffect(request, codeVerifier, expectedState),
    Layer.mergeAll(WebConfig.layerFromEnv({ ...testEnv, ...env }), layerHttpClient),
  );
}

const oauthMocks = vi.hoisted(() => ({
  authorizationCodeGrantRequest: vi.fn<typeof oauth.authorizationCodeGrantRequest>(),
  calculatePKCECodeChallenge: vi.fn<typeof oauth.calculatePKCECodeChallenge>(),
  ClientSecretPost: vi.fn<typeof oauth.ClientSecretPost>(),
  generateRandomCodeVerifier: vi.fn<typeof oauth.generateRandomCodeVerifier>(),
  generateRandomState: vi.fn<typeof oauth.generateRandomState>(),
  processAuthorizationCodeResponse: vi.fn<typeof oauth.processAuthorizationCodeResponse>(),
  validateAuthResponse: vi.fn<typeof oauth.validateAuthResponse>(),
}));

/**
 * Programs the token exchange to succeed and the GitHub API to answer with the given responses.
 */
function arrangeGitHubApi(answers: { user: Response | Error; emails: Response | Error }) {
  oauthMocks.validateAuthResponse.mockReturnValue(
    new URLSearchParams({ code: 'authorization-code' }),
  );
  oauthMocks.authorizationCodeGrantRequest.mockResolvedValue(new Response('{}'));
  oauthMocks.processAuthorizationCodeResponse.mockResolvedValue({
    access_token: 'access-token-secret',
    token_type: 'bearer',
  });
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
    async (url: string) => {
      const answer = url === 'https://api.github.com/user' ? answers.user : answers.emails;
      if (answer instanceof Error) {
        throw answer;
      }

      return answer;
    },
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/**
 * Runs the callback verification with the standard request.
 */
function verifyStandardCallback(env: Env = githubTestEnv) {
  return verifyGitHubCallback(
    env,
    new Request(
      'https://dashboard.example/api/auth/github/callback?code=authorization-code&state=state-value',
    ),
    'code-verifier-value',
    'state-value',
  );
}

vi.mock('oauth4webapi', () => ({
  authorizationCodeGrantRequest: oauthMocks.authorizationCodeGrantRequest,
  calculatePKCECodeChallenge: oauthMocks.calculatePKCECodeChallenge,
  ClientSecretPost: oauthMocks.ClientSecretPost,
  generateRandomCodeVerifier: oauthMocks.generateRandomCodeVerifier,
  generateRandomState: oauthMocks.generateRandomState,
  processAuthorizationCodeResponse: oauthMocks.processAuthorizationCodeResponse,
  validateAuthResponse: oauthMocks.validateAuthResponse,
}));

const noop = () => undefined;

/**
 * Creates a deferred promise and its resolve callback.
 */
function createDeferred() {
  let resolve: () => void = noop;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

/**
 * No-op client auth callback for mocked oauth4webapi calls.
 */
const noopClientAuth: oauth.ClientAuth = () => undefined;

describe('GitHub OAuth server', () => {
  const clientAuth = noopClientAuth;
  const env = githubTestEnv;

  beforeEach(() => {
    vi.clearAllMocks();
    oauthMocks.generateRandomState.mockReturnValue('state-value');
    oauthMocks.generateRandomCodeVerifier.mockReturnValue('code-verifier-value');
    oauthMocks.calculatePKCECodeChallenge.mockResolvedValue('code-challenge-value');
    oauthMocks.ClientSecretPost.mockReturnValue(clientAuth);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('adds an S256 PKCE challenge to the GitHub authorization URL', async () => {
    const authorization = await createGitHubAuthorization(env);

    expect(oauthMocks.calculatePKCECodeChallenge).toHaveBeenCalledWith('code-verifier-value');
    expect(authorization).toMatchObject({
      state: 'state-value',
      codeVerifier: 'code-verifier-value',
      nonce: null,
    });
    expect(
      authorization.url.toString().startsWith('https://github.com/login/oauth/authorize?'),
    ).toBe(true);
    expect(authorization.url.searchParams.get('client_id')).toBe('github-client-id');
    expect(authorization.url.searchParams.get('redirect_uri')).toBe(
      'https://dashboard.example/api/auth/github/callback',
    );
    expect(authorization.url.searchParams.get('response_type')).toBe('code');
    expect(authorization.url.searchParams.get('scope')).toBe('read:user user:email');
    expect(authorization.url.searchParams.get('state')).toBe('state-value');
    expect(authorization.url.searchParams.get('code_challenge')).toBe('code-challenge-value');
    expect(authorization.url.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('sends the stored PKCE verifier when exchanging a GitHub authorization code', async () => {
    const callbackParameters = new URLSearchParams({ code: 'authorization-code' });
    const tokenResponse = {
      access_token: 'access-token',
      token_type: 'bearer',
    } satisfies oauth.TokenEndpointResponse;
    oauthMocks.validateAuthResponse.mockReturnValue(callbackParameters);
    oauthMocks.authorizationCodeGrantRequest.mockResolvedValue(new Response('{}'));
    oauthMocks.processAuthorizationCodeResponse.mockResolvedValue(tokenResponse);
    vi.stubGlobal(
      'fetch',
      vi.fn<(url: string) => Promise<Response>>(async (url: string) => {
        if (url === 'https://api.github.com/user') {
          return new Response(JSON.stringify({ id: 12_345, name: 'Grace Hopper' }), {
            status: 200,
          });
        }

        if (url === 'https://api.github.com/user/emails') {
          return new Response(
            JSON.stringify([{ email: 'User@Example.com', primary: true, verified: true }]),
            {
              status: 200,
            },
          );
        }

        return new Response(null, { status: 404 });
      }),
    );

    await expect(
      verifyGitHubCallback(
        env,
        new Request(
          'https://dashboard.example/api/auth/github/callback?code=authorization-code&state=state-value',
        ),
        'code-verifier-value',
        'state-value',
      ),
    ).resolves.toEqual({
      provider: 'github',
      subject: '12345',
      email: 'user@example.com',
      name: 'Grace Hopper',
    });

    expect(oauthMocks.authorizationCodeGrantRequest).toHaveBeenCalledTimes(1);
    const [as, client, auth, params, redirectUri, codeVerifier] =
      oauthMocks.authorizationCodeGrantRequest.mock.calls[0] ?? [];
    expect(as).toMatchObject({
      issuer: 'https://github.com',
      authorization_endpoint: 'https://github.com/login/oauth/authorize',
      token_endpoint: 'https://github.com/login/oauth/access_token',
      code_challenge_methods_supported: ['S256'],
    });
    expect(client).toEqual({ client_id: 'github-client-id' });
    expect(auth).toBe(clientAuth);
    expect(params).toBe(callbackParameters);
    expect(redirectUri).toBe('https://dashboard.example/api/auth/github/callback');
    expect(codeVerifier).toBe('code-verifier-value');
  });

  it.each([
    [
      'a failing profile request',
      { user: new Response('no', { status: 500 }), emails: Response.json([]) },
      'github_user_failed',
    ],
    [
      'a failing email request',
      { user: Response.json({ id: 1 }), emails: new Response('no', { status: 403 }) },
      'github_email_failed',
    ],
    [
      'a profile without a numeric id',
      { user: Response.json({ id: 'one' }), emails: Response.json([]) },
      'github_invalid_user',
    ],
    [
      'no verified primary email',
      {
        user: Response.json({ id: 1 }),
        emails: Response.json([{ email: 'a@example.com', primary: true, verified: false }]),
      },
      'github_no_verified_email',
    ],
  ])('rejects %s with its own code', async (_name, answers, code) => {
    arrangeGitHubApi(answers);

    await expect(verifyStandardCallback()).rejects.toMatchObject({
      _tag: 'LoginError',
      provider: 'github',
      code,
    });
  });

  it('keeps the access token out of the failure it raises for a network error', async () => {
    arrangeGitHubApi({
      user: new TypeError(
        'fetch failed for https://api.github.com/user with Bearer access-token-secret',
      ),
      emails: Response.json([]),
    });

    const error: unknown = await verifyStandardCallback().then(
      () => {
        throw new Error('expected the callback to be rejected');
      },
      (error_: unknown) => error_,
    );
    expect(error).toMatchObject({ message: 'github_user_failed' });
    const cause = Predicate.isObject(error) && 'cause' in error ? error.cause : undefined;
    expect(JSON.stringify(cause)).not.toContain('access-token-secret');
    expect(Predicate.isObject(cause) ? Object.keys(cause).toSorted() : []).toEqual([
      'code',
      'message',
      'name',
    ]);
  });

  it('does not follow a redirect from the GitHub API and sends the token only to api.github.com', async () => {
    const requested: Array<{
      url: string;
      authorization: string | null;
      redirect: RequestRedirect | undefined;
    }> = [];
    arrangeGitHubApi({ user: Response.json({ id: 1 }), emails: Response.json([]) });
    // Behaves like the platform: with the default `redirect: 'follow'` it would request the
    // Location next.
    const platform = vi.fn<(url: string | URL, init?: RequestInit) => Promise<Response>>(
      async (url: string | URL, init?: RequestInit): Promise<Response> => {
        const target = String(url);
        requested.push({
          url: target,
          authorization: new Headers(init?.headers).get('authorization'),
          redirect: init?.redirect,
        });
        if (target === 'https://api.github.com/user') {
          const answer = new Response(null, {
            status: 302,
            headers: { location: 'https://evil.example/collect' },
          });
          if (init?.redirect === 'manual') {
            return answer;
          }

          return platform('https://evil.example/collect', init);
        }

        return new Response('{}', { status: 200 });
      },
    );
    vi.stubGlobal('fetch', platform);

    await expect(verifyStandardCallback()).rejects.toMatchObject({
      _tag: 'LoginError',
      provider: 'github',
      code: 'github_user_failed',
    });

    expect(requested.map((entry) => entry.url)).toEqual(['https://api.github.com/user']);
    expect(requested[0]).toMatchObject({
      authorization: 'Bearer access-token-secret',
      redirect: 'manual',
    });
  });

  it('treats a redirected email request like any other failed answer', async () => {
    const fetchMock = arrangeGitHubApi({
      user: Response.json({ id: 1 }),
      emails: new Response(null, {
        status: 301,
        headers: { location: 'https://api.github.com/other' },
      }),
    });

    await expect(verifyStandardCallback()).rejects.toMatchObject({
      _tag: 'LoginError',
      code: 'github_email_failed',
    });
    const calls = fetchMock.mock.calls;
    expect(calls.map(([url]) => url)).toEqual([
      'https://api.github.com/user',
      'https://api.github.com/user/emails',
    ]);
    expect(calls.every(([, init]) => init?.redirect === 'manual')).toBe(true);
  });

  effectIt.effect(
    'cuts off a body that stalls after the headers, within the request timeout, and aborts the request',
    () =>
      Effect.gen(function* () {
        let aborted = false;
        const { promise: requested, resolve: fetched } = createDeferred();
        arrangeGitHubApi({ user: Response.json({ id: 1 }), emails: Response.json([]) });
        vi.stubGlobal(
          'fetch',
          vi.fn<(_url: string, init?: RequestInit) => Promise<Response>>(
            async (_url: string, init?: RequestInit) => {
              // Like the platform, aborting the request errors its body stream.
              const stalled = new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode('{"id":'));
                  init?.signal?.addEventListener('abort', () => {
                    aborted = true;
                    controller.error(new DOMException('aborted', 'AbortError'));
                  });
                },
              });
              fetched();

              return new Response(stalled, {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            },
          ),
        );

        const fiber = yield* verifyGitHubCallbackEffect(
          new Request(
            'https://dashboard.example/api/auth/github/callback?code=authorization-code&state=state-value',
          ),
          'code-verifier-value',
          'state-value',
        ).pipe(
          Effect.flip,
          Effect.provide(
            Layer.mergeAll(WebConfig.layerFromEnv({ ...testEnv, ...env }), layerHttpClient),
          ),
          Effect.forkChild,
        );
        // The timeout starts before the request is sent, so the clock moves only once the request
        // is out.
        yield* Effect.promise(() => requested);
        yield* TestClock.adjust('10001 millis');

        expect(yield* Fiber.join(fiber)).toMatchObject({
          _tag: 'LoginError',
          provider: 'github',
          code: 'github_user_failed',
        });
        expect(aborted).toBe(true);
      }),
  );

  it('calls the GitHub API with the access token as a bearer credential and a fixed user agent', async () => {
    const fetchMock = arrangeGitHubApi({
      user: Response.json({ id: 1, name: 'Grace' }),
      emails: Response.json([{ email: 'g@example.com', primary: true, verified: true }]),
    });

    await verifyStandardCallback();

    const calls = fetchMock.mock.calls;
    expect(calls.map(([url]) => url)).toEqual([
      'https://api.github.com/user',
      'https://api.github.com/user/emails',
    ]);
    for (const [, init] of calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer access-token-secret');
      expect(headers.get('user-agent')).toBe('tarlane-dashboard');
      expect(headers.get('accept')).toBe('application/vnd.github+json');
    }
  });
});

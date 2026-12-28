import type { AuthAuditInput } from '@/server/services/audit-logs.service.ts';
import type { CreateSessionInput, SessionRejection } from '@/server/services/sessions.service.ts';
import type { LoginUser } from '@/server/services/users.service.ts';
import type { AuthRouteRuntime } from '@/test/auth-routes.ts';

import {
  buildAuthRouteRuntime,
  createCookieStore,
  forwardLogs,
  readRecordedLogs,
  runRouteGet,
  sealStateCookie,
  stateCookieCleared,
  writtenStateCookie,
} from '@/test/auth-routes.ts';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { GitHubOAuthIdentity } from './github.server.ts';
import type { AppSessionData } from './session.server.ts';

import { LoginError } from './login-error.server.ts';

const mocks = vi.hoisted(() => ({
  createUserSession: vi.fn<(input: CreateSessionInput) => Promise<string | null>>(),
  explainSessionRejection: vi.fn<(input: CreateSessionInput) => SessionRejection>(),
  findUserByEmail: vi.fn<(email: string) => Promise<LoginUser | null>>(),
  linkUserIdentity: vi.fn<(input: unknown) => Promise<string>>(),
  logError: vi.fn<(entry: unknown) => void>(),
  logWarn: vi.fn<(entry: unknown) => void>(),
  runtime: undefined as AuthRouteRuntime | undefined,
  sessionUpdate: vi.fn<(data: AppSessionData) => void>(),
  verifyGitHubCallback: vi.fn<(...args: Array<unknown>) => Promise<GitHubOAuthIdentity>>(),
  writeAuthAuditLog: vi.fn<(input: AuthAuditInput) => Promise<string>>(),
}));

// The provider protocol itself is covered by github.server.spec.ts; this spec scripts its outcome.
vi.mock('./github.server.ts', async () => {
  const { Effect: E } = await import('effect');

  return {
    createGitHubAuthorization: () =>
      E.succeed({
        url: new URL('https://idp.example/authorize?x=1'),
        state: 'state',
        codeVerifier: 'verifier',
        nonce: null,
      }),
    verifyGitHubCallback: (...args: Array<unknown>) =>
      E.tryPromise({
        try: () => mocks.verifyGitHubCallback(...args),
        catch: (error) =>
          new LoginError({
            provider: 'github',
            code: error instanceof Error ? error.message : String(error),
          }),
      }),
  };
});

vi.mock('@/server/runtime/layer.server.ts', () => ({ webRuntime: () => mocks.runtime }));

import { githubCallback as Route, githubStart as StartRoute } from './endpoints.ts';

const store = createCookieStore();
const githubEnv = {
  GITHUB_CLIENT_ID: 'github-client-id',
  GITHUB_CLIENT_SECRET: 'github-client-secret',
};

describe('GitHub OAuth callback route', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    store.values.clear();
    store.written.length = 0;
    await sealStateCookie(store, {
      provider: 'github',
      state: 'expected-state',
      codeVerifier: 'verifier',
      nonce: null,
    });
  });

  it('rejects mismatched callback state before provider verification without audit writes', async () => {
    const runtime = buildAuthRouteRuntime(mocks, store, githubEnv);
    mocks.runtime = runtime;
    const response = await runRouteGet(
      Route,
      'https://dashboard.example/api/auth/github/callback?code=code&state=wrong-state',
    );
    forwardLogs(readRecordedLogs(runtime), mocks);
    await runtime.dispose();

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/login?error=invalid_oauth_state');
    expect(stateCookieCleared(store, 'github')).toBe(true);
    expect(mocks.verifyGitHubCallback).not.toHaveBeenCalled();
    expect(mocks.writeAuthAuditLog).not.toHaveBeenCalled();
    expect(mocks.logWarn).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: expect.objectContaining({ provider: 'github', reason: 'invalid_oauth_state' }),
      }),
    );
  });

  it('ends on the login page after a provider logout, since GitHub login cannot be forced', async () => {
    mocks.verifyGitHubCallback.mockResolvedValueOnce({
      provider: 'github',
      subject: '1',
      email: 'ada@example.com',
      name: 'Ada',
    });
    mocks.findUserByEmail.mockResolvedValueOnce({ id: 'user-1', email: 'ada@example.com' });
    mocks.linkUserIdentity.mockResolvedValueOnce('identity-1');
    mocks.createUserSession.mockResolvedValueOnce(null);
    mocks.explainSessionRejection.mockReturnValueOnce('provider_logout');
    const runtime = buildAuthRouteRuntime(mocks, store, githubEnv);
    mocks.runtime = runtime;
    const response = await runRouteGet(
      Route,
      'https://dashboard.example/api/auth/github/callback?code=code&state=expected-state',
    );
    await runtime.dispose();

    expect(response.headers.get('Location')).toBe('/login?error=callback_failed');
    expect(mocks.sessionUpdate).not.toHaveBeenCalled();
    expect(mocks.writeAuthAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'auth.login.failure',
        provider: 'github',
        reason: 'provider_logout',
      }),
    );
  });

  it('starts login by storing sealed state and redirecting to GitHub', async () => {
    const runtime = buildAuthRouteRuntime(mocks, store, githubEnv);
    mocks.runtime = runtime;
    const response = await runRouteGet(
      StartRoute,
      'https://dashboard.example/api/auth/github/start',
    );
    await runtime.dispose();

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('https://idp.example/authorize?x=1');
    expect(await writtenStateCookie(store, 'github')).toMatchObject({
      provider: 'github',
      state: 'state',
      codeVerifier: 'verifier',
      nonce: null,
    });
  });

  it('signs in a known user after a verified callback', async () => {
    mocks.verifyGitHubCallback.mockResolvedValueOnce({
      provider: 'github',
      subject: '1',
      email: 'ada@example.com',
      name: 'Ada',
    });
    mocks.findUserByEmail.mockResolvedValueOnce({ id: 'user-1', email: 'ada@example.com' });
    mocks.linkUserIdentity.mockResolvedValueOnce('identity-1');
    mocks.createUserSession.mockResolvedValueOnce('session-row');
    const runtime = buildAuthRouteRuntime(mocks, store, githubEnv);
    mocks.runtime = runtime;
    const response = await runRouteGet(
      Route,
      'https://dashboard.example/api/auth/github/callback?code=code&state=expected-state',
    );
    await runtime.dispose();

    expect(response.headers.get('Location')).toBe('/');
    expect(mocks.createUserSession).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', loginProvider: 'github', authTime: null }),
    );
    expect(mocks.sessionUpdate).toHaveBeenCalledWith({ sessionId: 'session-id' });
    expect(stateCookieCleared(store, 'github')).toBe(true);
  });

  it('answers 404 on start and callback when GitHub login is disabled', async () => {
    const runtime = buildAuthRouteRuntime(mocks, store, {});
    mocks.runtime = runtime;
    const startResponse = await runRouteGet(
      StartRoute,
      'https://dashboard.example/api/auth/github/start',
    );
    const callbackResponse = await runRouteGet(
      Route,
      'https://dashboard.example/api/auth/github/callback?code=code&state=expected-state',
    );
    await runtime.dispose();

    expect(startResponse.status).toBe(404);
    expect(callbackResponse.status).toBe(404);
    expect(mocks.verifyGitHubCallback).not.toHaveBeenCalled();
    expect(mocks.writeAuthAuditLog).not.toHaveBeenCalled();
  });
});

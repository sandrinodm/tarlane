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

import type { GoogleOAuthIdentity } from './google.server.ts';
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
  verifyGoogleCallback: vi.fn<(...args: Array<unknown>) => Promise<GoogleOAuthIdentity>>(),
  writeAuthAuditLog: vi.fn<(input: AuthAuditInput) => Promise<string>>(),
}));

// The provider protocol itself is covered by google.server.spec.ts; this spec scripts its outcome.
vi.mock('./google.server.ts', async () => {
  const { Effect: E } = await import('effect');

  return {
    createGoogleAuthorization: () =>
      E.succeed({
        url: new URL('https://idp.example/authorize?x=1'),
        state: 'state',
        codeVerifier: 'verifier',
        nonce: 'nonce',
      }),
    verifyGoogleCallback: (...args: Array<unknown>) =>
      E.tryPromise({
        try: () => mocks.verifyGoogleCallback(...args),
        catch: (error) =>
          new LoginError({
            provider: 'google',
            code: error instanceof Error ? error.message : String(error),
          }),
      }),
  };
});

vi.mock('@/server/runtime/layer.server.ts', () => ({ webRuntime: () => mocks.runtime }));

import { googleCallback as Route, googleStart as StartRoute } from './endpoints.ts';

const store = createCookieStore();
const googleEnv = {
  GOOGLE_CLIENT_ID: 'google-client-id',
  GOOGLE_CLIENT_SECRET: 'google-client-secret',
};

describe('Google OAuth callback route', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    store.values.clear();
    store.written.length = 0;
    await sealStateCookie(store, {
      provider: 'google',
      state: 'expected-state',
      codeVerifier: 'verifier',
      nonce: 'nonce',
    });
  });

  it('rejects mismatched callback state before provider verification without audit writes', async () => {
    const runtime = buildAuthRouteRuntime(mocks, store, googleEnv);
    mocks.runtime = runtime;
    const response = await runRouteGet(
      Route,
      'https://dashboard.example/api/auth/google/callback?code=code&state=wrong-state',
    );
    forwardLogs(readRecordedLogs(runtime), mocks);
    await runtime.dispose();

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/login?error=invalid_oauth_state');
    expect(stateCookieCleared(store, 'google')).toBe(true);
    expect(mocks.verifyGoogleCallback).not.toHaveBeenCalled();
    expect(mocks.writeAuthAuditLog).not.toHaveBeenCalled();
    expect(mocks.logWarn).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: expect.objectContaining({ provider: 'google', reason: 'invalid_oauth_state' }),
      }),
    );
  });

  it('ends on the login page after a provider logout, since Google login cannot be forced', async () => {
    mocks.verifyGoogleCallback.mockResolvedValueOnce({
      provider: 'google',
      subject: 'google-1',
      email: 'ada@example.com',
      name: 'Ada',
      hostedDomain: null,
    });
    mocks.findUserByEmail.mockResolvedValueOnce({ id: 'user-1', email: 'ada@example.com' });
    mocks.linkUserIdentity.mockResolvedValueOnce('identity-1');
    mocks.createUserSession.mockResolvedValueOnce(null);
    mocks.explainSessionRejection.mockReturnValueOnce('provider_logout');
    const runtime = buildAuthRouteRuntime(mocks, store, googleEnv);
    mocks.runtime = runtime;
    const response = await runRouteGet(
      Route,
      'https://dashboard.example/api/auth/google/callback?code=code&state=expected-state',
    );
    await runtime.dispose();

    expect(response.headers.get('Location')).toBe('/login?error=callback_failed');
    expect(mocks.sessionUpdate).not.toHaveBeenCalled();
    expect(mocks.writeAuthAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'auth.login.failure',
        provider: 'google',
        reason: 'provider_logout',
      }),
    );
  });

  it('starts login by storing sealed state and redirecting to Google', async () => {
    const runtime = buildAuthRouteRuntime(mocks, store, googleEnv);
    mocks.runtime = runtime;
    const response = await runRouteGet(
      StartRoute,
      'https://dashboard.example/api/auth/google/start',
    );
    await runtime.dispose();

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('https://idp.example/authorize?x=1');
    expect(await writtenStateCookie(store, 'google')).toMatchObject({
      provider: 'google',
      state: 'state',
      codeVerifier: 'verifier',
      nonce: 'nonce',
    });
  });

  it('signs in a known user after a verified callback', async () => {
    mocks.verifyGoogleCallback.mockResolvedValueOnce({
      provider: 'google',
      subject: 'google-1',
      email: 'ada@example.com',
      name: 'Ada',
      hostedDomain: null,
    });
    mocks.findUserByEmail.mockResolvedValueOnce({ id: 'user-1', email: 'ada@example.com' });
    mocks.linkUserIdentity.mockResolvedValueOnce('identity-1');
    mocks.createUserSession.mockResolvedValueOnce('session-row');
    const runtime = buildAuthRouteRuntime(mocks, store, googleEnv);
    mocks.runtime = runtime;
    const response = await runRouteGet(
      Route,
      'https://dashboard.example/api/auth/google/callback?code=code&state=expected-state',
    );
    await runtime.dispose();

    expect(response.headers.get('Location')).toBe('/');
    expect(mocks.createUserSession).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', loginProvider: 'google', authTime: null }),
    );
    expect(mocks.sessionUpdate).toHaveBeenCalledWith({ sessionId: 'session-id' });
    expect(stateCookieCleared(store, 'google')).toBe(true);
  });

  it('rejects a callback whose stored state has no nonce', async () => {
    await sealStateCookie(store, {
      provider: 'google',
      state: 'expected-state',
      codeVerifier: 'verifier',
      nonce: null,
    });
    const runtime = buildAuthRouteRuntime(mocks, store, googleEnv);
    mocks.runtime = runtime;
    const response = await runRouteGet(
      Route,
      'https://dashboard.example/api/auth/google/callback?code=code&state=expected-state',
    );
    await runtime.dispose();

    expect(response.headers.get('Location')).toBe('/login?error=missing_oauth_state');
    expect(mocks.verifyGoogleCallback).not.toHaveBeenCalled();
  });

  it('answers 404 on start and callback when Google login is disabled', async () => {
    const runtime = buildAuthRouteRuntime(mocks, store, {});
    mocks.runtime = runtime;
    const startResponse = await runRouteGet(
      StartRoute,
      'https://dashboard.example/api/auth/google/start',
    );
    const callbackResponse = await runRouteGet(
      Route,
      'https://dashboard.example/api/auth/google/callback?code=code&state=expected-state',
    );
    await runtime.dispose();

    expect(startResponse.status).toBe(404);
    expect(callbackResponse.status).toBe(404);
    expect(mocks.verifyGoogleCallback).not.toHaveBeenCalled();
    expect(mocks.writeAuthAuditLog).not.toHaveBeenCalled();
  });
});

import type { Env } from '@/server/env.server.ts';
import type { AuthAuditInput } from '@/server/services/audit-logs.service.ts';
import type { CreateSessionInput, SessionRejection } from '@/server/services/sessions.service.ts';
import type { LoginUser } from '@/server/services/users.service.ts';
import type { AuthRouteRuntime } from '@/test/auth-routes.ts';

import { ProviderIdentityError } from '@/server/services/users.service.ts';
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
import { Schema } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { OidcIdentity } from './oidc.server.ts';
import type { AppSessionData } from './session.server.ts';

import { LoginError } from './login-error.server.ts';
import { LoginRejected } from './login-rejection.server.ts';

type OidcAuthorizationResult = {
  url: URL;
  state: string;
  codeVerifier: string;
  nonce: string;
};

const mocks = vi.hoisted(() => ({
  createOidcAuthorization: vi.fn<(...args: Array<unknown>) => Promise<OidcAuthorizationResult>>(),
  createUserSession: vi.fn<(input: CreateSessionInput) => Promise<string | null>>(),
  env: {} as Partial<Env>,
  explainSessionRejection: vi.fn<(input: CreateSessionInput) => SessionRejection>(),
  findUserByEmail: vi.fn<(email: string) => Promise<LoginUser | null>>(),
  linkUserIdentity: vi.fn<(input: unknown) => Promise<string>>(),
  logError: vi.fn<(entry: unknown) => void>(),
  logWarn: vi.fn<(entry: unknown) => void>(),
  runtime: undefined as AuthRouteRuntime | undefined,
  revokeUserSession: vi.fn<(token: string) => void>(),
  sessionData: vi.fn<() => AppSessionData>(),
  sessionUpdate: vi.fn<(data: AppSessionData) => void>(),
  verifyOidcCallback: vi.fn<(...args: Array<unknown>) => Promise<OidcIdentity>>(),
  writeAuthAuditLog: vi.fn<(input: AuthAuditInput) => Promise<string>>(),
}));

// The OIDC protocol itself is covered by oidc.server.spec.ts; these specs script its outcome.
vi.mock('./oidc.server.ts', async () => {
  const { Effect: E } = await import('effect');

  return {
    createOidcAuthorization: (...args: Array<unknown>) =>
      E.promise(() => mocks.createOidcAuthorization(...args)),
    verifyOidcCallback: (...args: Array<unknown>) =>
      E.tryPromise({
        try: () => mocks.verifyOidcCallback(...args),
        catch: (error) =>
          Schema.is(LoginRejected)(error)
            ? error
            : new LoginError({
                provider: 'oidc',
                code: error instanceof Error ? error.message : String(error),
              }),
      }),
  };
});

vi.mock('@/server/runtime/layer.server.ts', () => ({ webRuntime: () => mocks.runtime }));

import {
  auth0Callback as Auth0Callback,
  auth0Start as Auth0Start,
  oktaCallback as OktaCallback,
  oktaStart as OktaStart,
} from './endpoints.ts';

const store = createCookieStore();

/**
 * Runs a route's GET handler on a fresh runtime built from the scripted collaborators, then
 * forwards what the runtime logged to the log spies.
 */
async function get(route: (request: Request) => Promise<Response>, url: string): Promise<Response> {
  const runtime = buildAuthRouteRuntime(mocks, store, mocks.env);
  mocks.runtime = runtime;
  try {
    return await runRouteGet(route, url);
  } finally {
    forwardLogs(readRecordedLogs(runtime), mocks);
    await runtime.dispose();
  }
}

const providers = [
  { id: 'okta' as const, start: OktaStart, callback: OktaCallback },
  { id: 'auth0' as const, start: Auth0Start, callback: Auth0Callback },
];

describe.each(providers)('$id OIDC routes', ({ id, start, callback }) => {
  const callbackUrl = `https://dashboard.example/api/auth/${id}/callback?code=code&state=expected-state`;

  beforeEach(async () => {
    vi.clearAllMocks();
    store.values.clear();
    store.written.length = 0;
    mocks.env = {
      APP_PUBLIC_URL: 'https://dashboard.example',
      SESSION_IDLE_LIFETIME_SECONDS: '1800',
      SESSION_ABSOLUTE_LIFETIME_SECONDS: '3600',
      OKTA_ISSUER: 'example.okta.com',
      OKTA_CLIENT_ID: 'okta-client',
      OKTA_CLIENT_SECRET: 'okta-secret',
      AUTH0_ISSUER: 'tenant.auth0.com',
      AUTH0_CLIENT_ID: 'auth0-client',
      AUTH0_CLIENT_SECRET: 'auth0-secret',
    };
    await sealStateCookie(store, {
      provider: id,
      state: 'expected-state',
      codeVerifier: 'verifier',
      nonce: 'nonce',
    });
    mocks.verifyOidcCallback.mockResolvedValue({
      subject: 'sub-1',
      email: 'ada@example.com',
      name: 'Ada',
      sessionId: 'sid-1',
      authTime: 1_778_000_000 - 30,
    });
    mocks.findUserByEmail.mockResolvedValue({ id: 'user-1', email: 'ada@example.com' });
    mocks.linkUserIdentity.mockResolvedValue('identity-1');
    mocks.createOidcAuthorization.mockResolvedValue({
      url: new URL('https://idp.example/authorize?x=1'),
      state: 'state',
      codeVerifier: 'verifier',
      nonce: 'nonce',
    });
  });

  it('starts login by storing sealed state and redirecting to the provider', async () => {
    const response = await get(start, `https://dashboard.example/api/auth/${id}/start`);
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('https://idp.example/authorize?x=1');
    expect(await writtenStateCookie(store, id)).toEqual({
      provider: id,
      state: 'state',
      codeVerifier: 'verifier',
      nonce: 'nonce',
      expiresAt: 1_778_000_600,
    });
    const config = mocks.createOidcAuthorization.mock.calls[0]?.[0];
    expect(config).toMatchObject({
      id,
      issuer: id === 'okta' ? 'https://example.okta.com' : 'https://tenant.auth0.com/',
    });
  });

  it('forces fresh authentication for the allow-listed prompt=login parameter', async () => {
    await get(start, `https://dashboard.example/api/auth/${id}/start?prompt=login`);

    expect(mocks.createOidcAuthorization).toHaveBeenLastCalledWith(
      expect.anything(),
      'https://dashboard.example',
      {
        forceLogin: true,
      },
    );
    expect(await writtenStateCookie(store, id)).toEqual({
      provider: id,
      state: 'state',
      codeVerifier: 'verifier',
      nonce: 'nonce',
      forcedLogin: true,
      expiresAt: 1_778_000_600,
    });
  });

  it.each(['?prompt=none', '?prompt=consent', '?prompt=login%20consent', '?max_age=0', ''])(
    'does not force fresh authentication for query %j',
    async (query) => {
      await get(start, `https://dashboard.example/api/auth/${id}/start${query}`);

      expect(mocks.createOidcAuthorization).toHaveBeenLastCalledWith(
        expect.anything(),
        'https://dashboard.example',
        {
          forceLogin: false,
        },
      );
      expect(await writtenStateCookie(store, id)).toEqual({
        provider: id,
        state: 'state',
        codeVerifier: 'verifier',
        nonce: 'nonce',
        expiresAt: 1_778_000_600,
      });
    },
  );

  describe('a browser that already has a session', () => {
    beforeEach(() => {
      mocks.sessionData.mockReturnValue({ sessionId: 'previous-token' });
    });

    afterEach(() => {
      mocks.sessionData.mockReset();
    });

    it('ends the session that the new login replaces', async () => {
      mocks.createUserSession.mockResolvedValueOnce('session-row');

      const response = await get(callback, callbackUrl);
      expect(response.headers.get('Location')).toBe('/');
      expect(mocks.revokeUserSession.mock.calls).toEqual([['previous-token']]);
      expect(mocks.sessionUpdate).toHaveBeenCalledWith({ sessionId: 'session-id' });
    });

    it('keeps that session when the new login is refused', async () => {
      mocks.findUserByEmail.mockResolvedValue(null);

      await get(callback, callbackUrl);
      expect(mocks.revokeUserSession).not.toHaveBeenCalled();
    });
  });

  describe('near-expired authentication', () => {
    const now = 1_778_000_000;

    /**
     * Makes the provider report an authentication of the given age in seconds.
     */
    function authenticatedSecondsAgo(age: number): void {
      mocks.verifyOidcCallback.mockResolvedValue({
        subject: 'sub-1',
        email: 'ada@example.com',
        name: null,
        sessionId: 'sid-1',
        authTime: now - age,
      });
    }

    it('restarts login with prompt=login instead of creating a session that is about to expire', async () => {
      authenticatedSecondsAgo(3600 - 30);

      const response = await get(callback, callbackUrl);
      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe(`/api/auth/${id}/start?prompt=login`);
      expect(mocks.createUserSession).not.toHaveBeenCalled();
      expect(mocks.sessionUpdate).not.toHaveBeenCalled();
      expect(mocks.writeAuthAuditLog).not.toHaveBeenCalled();
      expect(stateCookieCleared(store, id)).toBe(true);
    });

    it('creates the session when at least 60 seconds remain', async () => {
      authenticatedSecondsAgo(3600 - 60);

      const response = await get(callback, callbackUrl);
      expect(response.headers.get('Location')).toBe('/');
      expect(mocks.createUserSession).toHaveBeenCalledWith(
        expect.objectContaining({ absoluteExpiresAt: now + 60 }),
      );
    });

    it('does not loop: a forced login is accepted even when little time remains', async () => {
      await sealStateCookie(store, {
        provider: id,
        state: 'expected-state',
        codeVerifier: 'verifier',
        nonce: 'nonce',
        forcedLogin: true,
      });
      authenticatedSecondsAgo(3600 - 30);

      const response = await get(callback, callbackUrl);
      expect(response.headers.get('Location')).toBe('/');
      expect(mocks.createUserSession).toHaveBeenCalledWith(
        expect.objectContaining({ absoluteExpiresAt: now + 30 }),
      );
    });

    it('rejects a forced login whose authentication is already past the session lifetime', async () => {
      await sealStateCookie(store, {
        provider: id,
        state: 'expected-state',
        codeVerifier: 'verifier',
        nonce: 'nonce',
        forcedLogin: true,
      });
      authenticatedSecondsAgo(3600);

      const response = await get(callback, callbackUrl);
      expect(response.headers.get('Location')).toBe('/login?error=callback_failed');
      expect(mocks.createUserSession).not.toHaveBeenCalled();
      expect(mocks.writeAuthAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'auth.login.failure',
          reason: 'authentication_too_old',
        }),
      );
    });

    it('still rejects unknown users before asking for fresh authentication', async () => {
      authenticatedSecondsAgo(3600 - 30);
      mocks.findUserByEmail.mockResolvedValue(null);

      const response = await get(callback, callbackUrl);
      expect(response.headers.get('Location')).toBe('/login?error=unknown_user');
    });
  });

  describe('rejected session creation', () => {
    beforeEach(() => {
      mocks.createUserSession.mockResolvedValueOnce(null);
    });

    it.each([
      ['unknown_user', '/login?error=unknown_user'],
      ['email_mismatch', '/login?error=email_mismatch'],
      ['identity_unlinked', '/login?error=callback_failed'],
      ['session_rejected', '/login?error=callback_failed'],
      ['logout_during_login', '/login?error=callback_failed'],
      ['provider_logout', `/api/auth/${id}/start?prompt=login`],
    ] as const)('audits %s and redirects to %s', async (reason, location) => {
      mocks.explainSessionRejection.mockReturnValue(reason);

      const response = await get(callback, callbackUrl);
      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe(location);
      expect(mocks.sessionUpdate).not.toHaveBeenCalled();
      expect(mocks.explainSessionRejection).toHaveBeenCalledWith(
        mocks.createUserSession.mock.calls[0]?.[0],
      );
      expect(mocks.writeAuthAuditLog).toHaveBeenCalledTimes(1);
      expect(mocks.writeAuthAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'auth.login.failure',
          actorUserId: null,
          actorLabel: 'ada@example.com',
          targetUserId: 'user-1',
          provider: id,
          reason,
        }),
      );
      expect(mocks.logWarn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'auth.login.failure',
          fields: expect.objectContaining({ provider: id, reason }),
        }),
      );
    });

    it('does not loop: a forced login that is rejected again ends on the login page', async () => {
      await sealStateCookie(store, {
        provider: id,
        state: 'expected-state',
        codeVerifier: 'verifier',
        nonce: 'nonce',
        forcedLogin: true,
      });
      mocks.explainSessionRejection.mockReturnValue('provider_logout');

      const response = await get(callback, callbackUrl);
      expect(response.headers.get('Location')).toBe('/login?error=callback_failed');
      expect(mocks.sessionUpdate).not.toHaveBeenCalled();
      expect(mocks.writeAuthAuditLog).toHaveBeenCalledTimes(1);
    });

    it('still warns and audits the failure when its cause cannot be read', async () => {
      mocks.explainSessionRejection.mockImplementationOnce(() => {
        throw new Error('d1 unavailable');
      });

      const response = await get(callback, callbackUrl);
      expect(response.headers.get('Location')).toBe('/login?error=callback_failed');
      expect(mocks.sessionUpdate).not.toHaveBeenCalled();
      expect(mocks.writeAuthAuditLog).toHaveBeenCalledTimes(1);
      expect(mocks.writeAuthAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'auth.login.failure',
          targetUserId: 'user-1',
          provider: id,
          reason: 'session_rejected',
        }),
      );
      expect(mocks.logWarn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'auth.login.failure',
          fields: expect.objectContaining({ provider: id, reason: 'session_rejected' }),
        }),
      );
      expect(mocks.logError).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'auth.login.explanation_failed' }),
      );
    });

    it('keeps the redirect when the failure audit write fails', async () => {
      mocks.explainSessionRejection.mockReturnValue('provider_logout');
      mocks.writeAuthAuditLog.mockRejectedValueOnce(new Error('d1 unavailable'));

      const response = await get(callback, callbackUrl);
      expect(response.headers.get('Location')).toBe(`/api/auth/${id}/start?prompt=login`);
    });
  });

  it('answers 404 on start and callback when the provider is not configured', async () => {
    mocks.env = { ...mocks.env, [`${id.toUpperCase()}_CLIENT_ID`]: '' };

    expect((await get(start, `https://dashboard.example/api/auth/${id}/start`)).status).toBe(404);
    expect((await get(callback, callbackUrl)).status).toBe(404);
    expect(mocks.createOidcAuthorization).not.toHaveBeenCalled();
    expect(store.written).toEqual([]);
  });

  it('answers 404 when the issuer is not https or the secret is missing', async () => {
    mocks.env = { ...mocks.env, [`${id.toUpperCase()}_ISSUER`]: 'http://insecure.example' };
    expect((await get(callback, callbackUrl)).status).toBe(404);

    mocks.env = {
      ...mocks.env,
      [`${id.toUpperCase()}_ISSUER`]: 'idp.example',
      [`${id.toUpperCase()}_CLIENT_SECRET`]: '',
    };
    expect((await get(callback, callbackUrl)).status).toBe(404);
  });

  it('signs in an existing user, pins the identity and audits the success', async () => {
    const response = await get(callback, callbackUrl);
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/');
    expect(stateCookieCleared(store, id)).toBe(true);
    expect(mocks.verifyOidcCallback).toHaveBeenCalledWith(
      expect.objectContaining({ id }),
      'https://dashboard.example',
      expect.any(Request),
      'verifier',
      'expected-state',
      'nonce',
    );
    expect(mocks.linkUserIdentity).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        provider: id,
        providerSubject: 'sub-1',
        email: 'ada@example.com',
        emailVerified: true,
        providerClaims: {
          sub: 'sub-1',
          iss: id === 'okta' ? 'https://example.okta.com' : 'https://tenant.auth0.com/',
          email: 'ada@example.com',
          email_verified: true,
          name: 'Ada',
        },
      }),
    );
    expect(mocks.createUserSession).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1' }),
    );
    expect(mocks.sessionUpdate).toHaveBeenCalledWith({ sessionId: 'session-id' });
    expect(mocks.writeAuthAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'auth.login.success',
        provider: id,
        identityId: 'identity-1',
        actorUserId: 'user-1',
      }),
    );
  });

  it('stores the provider, subject, provider session id and auth_time on the session', async () => {
    await get(callback, callbackUrl);

    expect(mocks.createUserSession).toHaveBeenCalledWith(
      expect.objectContaining({
        loginProvider: id,
        providerSubject: 'sub-1',
        providerSessionId: 'sid-1',
        authTime: 1_778_000_000 - 30,
      }),
    );
  });

  it('stores a null provider session id when the provider issues no sid', async () => {
    mocks.verifyOidcCallback.mockResolvedValue({
      subject: 'sub-1',
      email: 'ada@example.com',
      name: null,
      sessionId: null,
      authTime: 1_778_000_000,
    });

    await get(callback, callbackUrl);

    expect(mocks.createUserSession).toHaveBeenCalledWith(
      expect.objectContaining({ providerSessionId: null }),
    );
  });

  it('bounds the absolute expiry by the provider authentication time and caps the idle expiry', async () => {
    const now = 1_778_000_000;
    mocks.verifyOidcCallback.mockResolvedValue({
      subject: 'sub-1',
      email: 'ada@example.com',
      name: null,
      sessionId: null,
      authTime: now - 3400,
    });

    await get(callback, callbackUrl);

    expect(mocks.createUserSession).toHaveBeenCalledWith(
      expect.objectContaining({ absoluteExpiresAt: now + 200, idleExpiresAt: now + 200 }),
    );
  });

  it('uses the full lifetime from now when the authentication is recent', async () => {
    const now = 1_778_000_000;
    mocks.verifyOidcCallback.mockResolvedValue({
      subject: 'sub-1',
      email: 'ada@example.com',
      name: null,
      sessionId: null,
      authTime: now + 5,
    });

    await get(callback, callbackUrl);

    expect(mocks.createUserSession).toHaveBeenCalledWith(
      expect.objectContaining({ absoluteExpiresAt: now + 3600, idleExpiresAt: now + 1800 }),
    );
  });

  it('rejects unknown users without creating an account or session', async () => {
    mocks.findUserByEmail.mockResolvedValue(null);

    const response = await get(callback, callbackUrl);
    expect(response.headers.get('Location')).toBe('/login?error=unknown_user');
    expect(mocks.linkUserIdentity).not.toHaveBeenCalled();
    expect(mocks.createUserSession).not.toHaveBeenCalled();
    expect(mocks.writeAuthAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'auth.login.failure',
        provider: id,
        reason: 'unknown_user',
      }),
    );
  });

  it('rejects an identity already pinned to another user', async () => {
    mocks.linkUserIdentity.mockRejectedValue(
      new ProviderIdentityError({
        reason: 'conflict',
        message: 'Provider identity is linked to a different user',
      }),
    );

    const response = await get(callback, callbackUrl);
    expect(response.headers.get('Location')).toBe('/login?error=identity_conflict');
    expect(mocks.createUserSession).not.toHaveBeenCalled();
    expect(mocks.writeAuthAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'auth.login.failure',
        provider: id,
        reason: 'identity_conflict',
      }),
    );
  });

  it('maps verification failures to callback_failed without leaking details or flooding audit logs', async () => {
    mocks.verifyOidcCallback.mockRejectedValue(new Error(`${id}_callback_failed`));

    const response = await get(callback, callbackUrl);
    expect(response.headers.get('Location')).toBe('/login?error=callback_failed');
    expect(mocks.createUserSession).not.toHaveBeenCalled();
    expect(mocks.writeAuthAuditLog).not.toHaveBeenCalled();
    expect(mocks.logError).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'auth.callback.failed',
        fields: expect.objectContaining({ provider: id }),
      }),
    );
  });

  it.each(['email_not_verified', 'connection_not_allowed'] as const)(
    'reports the %s rejection with its own audited reason',
    async (reason) => {
      mocks.verifyOidcCallback.mockRejectedValue(new LoginRejected({ reason }));

      const response = await get(callback, callbackUrl);
      expect(response.headers.get('Location')).toBe(`/login?error=${reason}`);
      expect(mocks.findUserByEmail).not.toHaveBeenCalled();
      expect(mocks.createUserSession).not.toHaveBeenCalled();
      expect(mocks.sessionUpdate).not.toHaveBeenCalled();
      expect(mocks.writeAuthAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({ eventType: 'auth.login.failure', provider: id, reason }),
      );
      expect(mocks.logWarn).toHaveBeenCalledWith(
        expect.objectContaining({ fields: expect.objectContaining({ provider: id, reason }) }),
      );
      expect(mocks.logError).not.toHaveBeenCalled();
    },
  );

  it('does not fail the login when the success audit write fails, and logs the failure', async () => {
    mocks.writeAuthAuditLog.mockRejectedValueOnce(new Error('d1 unavailable'));

    const response = await get(callback, callbackUrl);
    expect(response.headers.get('Location')).toBe('/');
    expect(mocks.createUserSession).toHaveBeenCalledTimes(1);
    expect(mocks.sessionUpdate).toHaveBeenCalledWith({ sessionId: 'session-id' });
    expect(mocks.logError).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'auth.audit_log.failed',
        fields: expect.objectContaining({ auditEventType: 'auth.login.success', provider: id }),
      }),
    );
  });

  it('answers a failed login with the same reason when the failure audit write fails too', async () => {
    mocks.findUserByEmail.mockResolvedValue(null);
    mocks.writeAuthAuditLog.mockRejectedValueOnce(new Error('d1 unavailable'));

    const response = await get(callback, callbackUrl);
    expect(response.headers.get('Location')).toBe('/login?error=unknown_user');
    expect(mocks.createUserSession).not.toHaveBeenCalled();
    expect(mocks.sessionUpdate).not.toHaveBeenCalled();
    expect(mocks.logError).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'auth.audit_log.failed',
        fields: expect.objectContaining({
          auditEventType: 'auth.login.failure',
          reason: 'unknown_user',
        }),
      }),
    );
  });

  it('creates the session row before it writes the session cookie', async () => {
    await get(callback, callbackUrl);

    const row = mocks.createUserSession.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY;
    const cookie = mocks.sessionUpdate.mock.invocationCallOrder[0] ?? Number.NEGATIVE_INFINITY;
    expect(row).toBeLessThan(cookie);
  });

  it('never creates a session when the linked identity step fails unexpectedly', async () => {
    mocks.linkUserIdentity.mockRejectedValueOnce(new Error('d1 unavailable'));

    const response = await get(callback, callbackUrl);
    expect(response.headers.get('Location')).toBe('/login?error=callback_failed');
    expect(mocks.createUserSession).not.toHaveBeenCalled();
    expect(mocks.sessionUpdate).not.toHaveBeenCalled();
  });

  it('ignores any destination the callback request asks for', async () => {
    const response = await get(
      callback,
      `https://dashboard.example/api/auth/${id}/callback?code=code&state=expected-state&next=https://evil.example&redirect_uri=https://evil.example&returnTo=//evil.example`,
    );
    expect(response.headers.get('Location')).toBe('/');
  });

  it('logs an identity provider error response without creating a session or flooding audit logs', async () => {
    mocks.verifyOidcCallback.mockRejectedValue(new Error(`${id}_callback_failed`));

    const response = await get(
      callback,
      `https://dashboard.example/api/auth/${id}/callback?error=access_denied&state=expected-state`,
    );
    expect(response.headers.get('Location')).toBe('/login?error=callback_failed');
    expect(mocks.createUserSession).not.toHaveBeenCalled();
    expect(mocks.sessionUpdate).not.toHaveBeenCalled();
    expect(mocks.writeAuthAuditLog).not.toHaveBeenCalled();
    expect(mocks.logError).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'auth.callback.failed',
        fields: expect.objectContaining({ provider: id }),
      }),
    );
  });

  it('redirects with missing_oauth_state when the state cookie is absent', async () => {
    store.values.clear();

    const response = await get(callback, callbackUrl);
    expect(response.headers.get('Location')).toBe('/login?error=missing_oauth_state');
    expect(mocks.verifyOidcCallback).not.toHaveBeenCalled();
    expect(mocks.writeAuthAuditLog).not.toHaveBeenCalled();
  });

  it('requires a nonce in the stored state', async () => {
    await sealStateCookie(store, {
      provider: id,
      state: 'expected-state',
      codeVerifier: 'verifier',
      nonce: null,
    });

    const response = await get(callback, callbackUrl);
    expect(response.headers.get('Location')).toBe('/login?error=missing_oauth_state');
  });

  it('rejects a mismatched callback state before provider verification', async () => {
    const response = await get(
      callback,
      `https://dashboard.example/api/auth/${id}/callback?code=c&state=wrong`,
    );
    expect(response.headers.get('Location')).toBe('/login?error=invalid_oauth_state');
    expect(stateCookieCleared(store, id)).toBe(true);
    expect(mocks.verifyOidcCallback).not.toHaveBeenCalled();
    expect(mocks.writeAuthAuditLog).not.toHaveBeenCalled();
    expect(mocks.logWarn).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: expect.objectContaining({ provider: id, reason: 'invalid_oauth_state' }),
      }),
    );
  });
});

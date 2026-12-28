import type { SessionUser } from '@/server/services/sessions.service.ts';
import type { RegistryManagementFixture } from '@/test/test-utils.ts';

import { deriveSecretKey } from '@/server/auth/keys.server.ts';
import { Session, signSessionData } from '@/server/auth/session.server.ts';
import { WebConfig } from '@/server/runtime/config.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { Cookies } from '@/server/runtime/request.server.ts';
import { Sessions } from '@/server/services/sessions.service.ts';
import {
  runTest,
  runWithClient,
  runWithLayer,
  runWithLayerUnmapped,
  testEnv,
  testServices,
} from '@/test/runtime.ts';
import { createRegistryManagementFixture, seedRegistryUser } from '@/test/test-utils.ts';
import * as schema from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { Effect, Layer } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import {
  getAuthProviderConfigHandler,
  getCurrentUserHandler,
  requireAdminHandler,
  requireUserHandler,
} from './operations.server.ts';

const secret = 'x'.repeat(32);

/**
 * Builds the `__Host-tarlane_auth` cookie value the session service accepts.
 */
async function sessionCookie(sessionId: string): Promise<string> {
  return signSessionData({ sessionId }, await deriveSecretKey(secret, 'session-cookie', 'HMAC'));
}

describe('auth functions', () => {
  const loadUser =
    vi.fn<(token: string, now: number, idle: number) => Promise<SessionUser | null>>();
  let fixture: RegistryManagementFixture;

  /**
   * Layer with the real session cookie handling and a scripted Sessions service.
   */
  async function scriptedLayer(sessionId: string | undefined, env: Partial<typeof testEnv> = {}) {
    const cookies =
      sessionId === undefined ? {} : { '__Host-tarlane_auth': await sessionCookie(sessionId) };
    const sessions = Layer.succeed(
      Sessions,
      Sessions.of({
        newToken: Effect.succeed('token'),
        create: () => Effect.succeed('ses_id'),
        explainRejection: () => Effect.succeed('session_rejected'),
        loadUser: (token, now, idle) => Effect.promise(() => loadUser(token, now, idle)),
        revoke: () => Effect.void,
      }),
    );
    const config = WebConfig.layerFromEnv({
      ...testEnv,
      SESSION_IDLE_LIFETIME_SECONDS: '42',
      ...env,
    });
    const services = Layer.mergeAll(Session.layer, sessions).pipe(
      Layer.provideMerge(Layer.mergeAll(config, Cookies.layerTest(cookies))),
    );
    return CurrentUser.layer.pipe(Layer.provideMerge(services));
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(150_000));
    vi.clearAllMocks();
    fixture = createRegistryManagementFixture();
  });

  afterEach(() => {
    fixture.close();
    vi.useRealTimers();
  });

  it('returns null without touching the session store when the request has no session id', async () => {
    await expect(
      runWithLayer(getCurrentUserHandler(), await scriptedLayer(undefined)),
    ).resolves.toBeNull();

    expect(loadUser).not.toHaveBeenCalled();
  });

  it('loads and maps the current user from the active request session', async () => {
    loadUser.mockResolvedValue({
      sessionId: 'session-row-id',
      userId: 'user-1',
      email: 'admin@example.com',
      displayName: 'Admin',
      role: 'admin',
    });

    await expect(
      runWithLayer(getCurrentUserHandler(), await scriptedLayer('opaque-session-token')),
    ).resolves.toEqual({
      id: 'user-1',
      email: 'admin@example.com',
      displayName: 'Admin',
      role: 'admin',
    });

    expect(loadUser).toHaveBeenCalledWith('opaque-session-token', 150, 42);
  });

  it('returns null when the request session no longer resolves to a user', async () => {
    loadUser.mockResolvedValue(null);

    await expect(
      runWithLayer(getCurrentUserHandler(), await scriptedLayer('stale-session-token')),
    ).resolves.toBeNull();
  });

  it('returns the current user for authenticated requireUser calls', async () => {
    loadUser.mockResolvedValue({
      sessionId: 'session-row-id',
      userId: 'user-1',
      email: 'admin@example.com',
      displayName: null,
      role: 'admin',
    });

    await expect(
      runWithLayer(requireUserHandler(), await scriptedLayer('opaque-session-token')),
    ).resolves.toEqual({
      id: 'user-1',
      email: 'admin@example.com',
      displayName: null,
      role: 'admin',
    });
  });

  it('redirects anonymous requireUser calls to login', async () => {
    await expect(
      runWithLayer(requireUserHandler(), await scriptedLayer(undefined)),
    ).rejects.toMatchObject({
      _tag: 'Redirect',
      options: { to: '/login' },
    });
  });

  it('reports only providers with both client id and secret configured', async () => {
    await expect(
      runTest(getAuthProviderConfigHandler(), {
        db: fixture.db,
        env: {
          GOOGLE_CLIENT_ID: 'google-client-id',
          GOOGLE_CLIENT_SECRET: 'google-client-secret',
          GITHUB_CLIENT_ID: 'github-client-id',
          GITHUB_CLIENT_SECRET: '',
        },
      }),
    ).resolves.toEqual({
      google: true,
      github: false,
      okta: false,
      auth0: false,
    });
  });

  it('enables Okta and Auth0 only with an https issuer, client id and secret', async () => {
    await expect(
      runTest(getAuthProviderConfigHandler(), {
        db: fixture.db,
        env: {
          OKTA_ISSUER: 'example.okta.com',
          OKTA_CLIENT_ID: 'okta-client',
          OKTA_CLIENT_SECRET: 'okta-secret',
          AUTH0_ISSUER: 'http://tenant.auth0.com',
          AUTH0_CLIENT_ID: 'auth0-client',
          AUTH0_CLIENT_SECRET: 'auth0-secret',
        },
      }),
    ).resolves.toMatchObject({ okta: true, auth0: false });
  });
});

describe('current user against the session database', () => {
  let fixture: RegistryManagementFixture;

  /**
   * Layer over the real session rows with the given request cookies.
   */
  function realLayer(cookies: Record<string, string>, env: Partial<typeof testEnv> = {}) {
    return CurrentUser.layer.pipe(
      Layer.provideMerge(
        testServices({
          db: fixture.db,
          cookies,
          env: { SESSION_IDLE_LIFETIME_SECONDS: '900', ...env },
        }),
      ),
    );
  }

  /**
   * Stores a session row for a token and returns the signed cookie that carries it.
   */
  async function seedSession(
    token: string,
    input: { role?: 'admin' | 'member'; idleExpiresAt?: number; absoluteExpiresAt?: number },
  ) {
    await seedRegistryUser(fixture.db, {
      id: 'user-1',
      email: 'user@example.com',
      displayName: 'User',
      role: input.role ?? 'member',
    });
    await runWithClient(
      fixture.db,
      Sessions.use((sessions) =>
        sessions.create({
          userId: 'user-1',
          token,
          lastIp: null,
          now: 100,
          idleExpiresAt: input.idleExpiresAt ?? 1000,
          absoluteExpiresAt: input.absoluteExpiresAt ?? 5000,
          loginProvider: 'github',
          providerSubject: 'subject',
          providerSessionId: null,
          authTime: null,
        }),
      ),
      Sessions.layer,
    );
    return { '__Host-tarlane_auth': await sessionCookie(token) };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(200_000));
    fixture = createRegistryManagementFixture();
  });

  afterEach(() => {
    fixture.close();
    vi.useRealTimers();
  });

  it('loads the user from a signed cookie and extends the idle expiry', async () => {
    const cookies = await seedSession('token-a', {
      idleExpiresAt: 1000,
      absoluteExpiresAt: 5000,
    });
    await expect(runWithLayer(getCurrentUserHandler(), realLayer(cookies))).resolves.toEqual({
      id: 'user-1',
      email: 'user@example.com',
      displayName: 'User',
      role: 'member',
    });

    const row = await runSql(
      Sql.readFirst(
        schema.userSessions,
        fixture.db`SELECT *
FROM "user_sessions"`,
      ),
    );
    expect(row).toMatchObject({ lastSeenAt: 200, idleExpiresAt: 1100, absoluteExpiresAt: 5000 });
  });

  it('treats a cookie signed with another secret as anonymous without touching sessions', async () => {
    const cookies = await seedSession('token-a', {});
    fixture.sqlStatements.length = 0;

    await expect(
      runWithLayer(getCurrentUserHandler(), realLayer(cookies, { SESSION_SECRET: 'y'.repeat(32) })),
    ).resolves.toBeNull();

    expect(fixture.sqlStatements).toEqual([]);
  });

  it('deletes an expired session and treats the request as anonymous', async () => {
    const cookies = await seedSession('token-a', { idleExpiresAt: 150 });
    await expect(runWithLayer(getCurrentUserHandler(), realLayer(cookies))).resolves.toBeNull();

    expect(
      await runSql(
        Sql.readRows(
          schema.userSessions,
          fixture.db`SELECT *
FROM "user_sessions"
WHERE "user_sessions"."user_id" = ${'user-1'}`,
        ),
      ),
    ).toEqual([]);
  });

  it('lets administrators through requireAdmin', async () => {
    const cookies = await seedSession('token-a', { role: 'admin' });
    await expect(runWithLayer(requireAdminHandler(), realLayer(cookies))).resolves.toMatchObject({
      role: 'admin',
    });
  });

  it('refuses members in requireAdmin with the administrator message', async () => {
    const cookies = await seedSession('token-a', { role: 'member' });
    await expect(runWithLayer(requireAdminHandler(), realLayer(cookies))).rejects.toThrow(
      'This action requires an administrator. Ask an admin to change your role.',
    );
  });

  it('redirects anonymous requireAdmin calls to login', async () => {
    await expect(runWithLayer(requireAdminHandler(), realLayer({}))).rejects.toMatchObject({
      options: { to: '/login' },
    });
  });

  it('fails with the session secret message only when a session is used', async () => {
    const cookies = await seedSession('token-a', {});
    await expect(
      runWithLayerUnmapped(
        getCurrentUserHandler(),
        realLayer(cookies, { SESSION_SECRET: 'too-short' }),
      ),
    ).rejects.toThrow('SESSION_SECRET must be at least 32 characters');
  });
});

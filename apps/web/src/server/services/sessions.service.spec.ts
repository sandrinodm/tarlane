import type { DatabaseClient } from '@tarlane/db/d1';

import { runRaw, runWithClient } from '@/test/runtime.ts';
import { Hashing } from '@tarlane/crypto';
import * as schema from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import type { RegistryManagementFixture } from '../../test/test-utils.ts';
import type { CreateSessionInput } from './sessions.service.ts';

import { createRegistryManagementFixture } from '../../test/test-utils.ts';
import { hashSessionId as hashSessionIdEffect } from '../auth/session-token.server.ts';
import { IdpLogout } from './idp-logout.service.ts';
import { Sessions } from './sessions.service.ts';

/**
 * Hashes a session token the way the database stores it.
 */
function hashSessionId(token: string): Promise<string> {
  return runRaw(hashSessionIdEffect(token), Hashing.layer);
}

/**
 * Creates a persisted user session over an Effect SQL client.
 */
function createUserSession(db: DatabaseClient, input: CreateSessionInput) {
  return runWithClient(
    db,
    Sessions.use((sessions) => sessions.create(input)),
    Sessions.layer,
  );
}

/**
 * Explains why a session was not created over an Effect SQL client.
 */
function explainRejection(db: DatabaseClient, input: CreateSessionInput) {
  return runWithClient(
    db,
    Sessions.use((sessions) => sessions.explainRejection(input)),
    Sessions.layer,
  );
}

/**
 * Loads the user for an unexpired session token over an Effect SQL client.
 */
function loadUserForSession(
  db: DatabaseClient,
  token: string,
  now: number,
  idleLifetimeSeconds: number,
) {
  return runWithClient(
    db,
    Sessions.use((sessions) => sessions.loadUser(token, now, idleLifetimeSeconds)),
    Sessions.layer,
  );
}

/**
 * Deletes a persisted user session over an Effect SQL client.
 */
function revokeUserSession(db: DatabaseClient, token: string) {
  return runWithClient(
    db,
    Sessions.use((sessions) => sessions.revoke(token)),
    Sessions.layer,
  );
}

describe('user session services', () => {
  let fixture: RegistryManagementFixture;

  beforeEach(() => {
    fixture = createRegistryManagementFixture();
  });

  afterEach(() => {
    fixture.close();
  });

  it('creates a stored session id and loads the user for the opaque token', async () => {
    await runSql(
      fixture.db`INSERT INTO "users" ${fixture.db.insert({
        id: 'user-1',
        email: 'admin@example.com',
        displayName: 'Admin',
      })}`,
    );

    const sessionId = await createUserSession(fixture.db, {
      userId: 'user-1',
      token: 'opaque-token',
      lastIp: '203.0.113.10',
      now: 100,
      idleExpiresAt: 180,
      absoluteExpiresAt: 300,
      loginProvider: 'google',
      providerSubject: 'sub-1',
      providerSessionId: null,
      authTime: null,
    });
    expect(sessionId).toMatch(/^ses_[A-Za-z0-9]{21}$/);
    const sessionTokenHash = await hashSessionId('opaque-token');
    const stored = await runSql(
      Sql.first(
        {
          sessionId: schema.userSessions.fields.sessionId,
          lastIp: schema.userSessions.fields.lastIp,
          lastSeenAt: schema.userSessions.fields.lastSeenAt,
          idleExpiresAt: schema.userSessions.fields.idleExpiresAt,
          absoluteExpiresAt: schema.userSessions.fields.absoluteExpiresAt,
        },
        fixture.db`SELECT "user_sessions"."session_id" AS "sessionId",
  "user_sessions"."last_ip" AS "lastIp",
  "user_sessions"."last_seen_at" AS "lastSeenAt",
  "user_sessions"."idle_expires_at" AS "idleExpiresAt",
  "user_sessions"."absolute_expires_at" AS "absoluteExpiresAt"
FROM "user_sessions"
WHERE "user_sessions"."id" = ${sessionId}`,
      ),
    );
    expect(stored).toEqual({
      sessionId: sessionTokenHash,
      lastIp: '203.0.113.10',
      lastSeenAt: 100,
      idleExpiresAt: 180,
      absoluteExpiresAt: 300,
    });
    expect(stored?.sessionId).not.toBe('opaque-token');

    const loaded = await loadUserForSession(fixture.db, 'opaque-token', 150, 30);
    expect(loaded).toEqual({
      sessionId,
      userId: 'user-1',
      email: 'admin@example.com',
      displayName: 'Admin',
      role: 'admin',
    });

    const refreshed = await runSql(
      Sql.first(
        {
          lastSeenAt: schema.userSessions.fields.lastSeenAt,
          idleExpiresAt: schema.userSessions.fields.idleExpiresAt,
          absoluteExpiresAt: schema.userSessions.fields.absoluteExpiresAt,
        },
        fixture.db`SELECT "user_sessions"."last_seen_at" AS "lastSeenAt", "user_sessions"."idle_expires_at" AS "idleExpiresAt", "user_sessions"."absolute_expires_at" AS "absoluteExpiresAt"
FROM "user_sessions"
WHERE "user_sessions"."id" = ${sessionId}`,
      ),
    );
    expect(refreshed).toEqual({ lastSeenAt: 150, idleExpiresAt: 180, absoluteExpiresAt: 300 });
  });

  it('touches the idle expiry without changing the absolute expiry', async () => {
    await runSql(
      fixture.db`INSERT INTO "users" ${fixture.db.insert({
        id: 'user-1',
        email: 'admin@example.com',
        displayName: 'Admin',
      })}`,
    );

    const sessionId = await createUserSession(fixture.db, {
      userId: 'user-1',
      token: 'opaque-token',
      lastIp: '203.0.113.10',
      now: 100,
      idleExpiresAt: 180,
      absoluteExpiresAt: 300,
      loginProvider: 'google',
      providerSubject: 'sub-1',
      providerSessionId: null,
      authTime: null,
    });
    await expect(loadUserForSession(fixture.db, 'opaque-token', 150, 75)).resolves.toMatchObject({
      sessionId,
      userId: 'user-1',
    });

    const refreshed = await runSql(
      Sql.first(
        {
          lastSeenAt: schema.userSessions.fields.lastSeenAt,
          idleExpiresAt: schema.userSessions.fields.idleExpiresAt,
          absoluteExpiresAt: schema.userSessions.fields.absoluteExpiresAt,
        },
        fixture.db`SELECT "user_sessions"."last_seen_at" AS "lastSeenAt", "user_sessions"."idle_expires_at" AS "idleExpiresAt", "user_sessions"."absolute_expires_at" AS "absoluteExpiresAt"
FROM "user_sessions"
WHERE "user_sessions"."id" = ${sessionId}`,
      ),
    );
    expect(refreshed).toEqual({ lastSeenAt: 150, idleExpiresAt: 225, absoluteExpiresAt: 300 });
  });

  it('caps touched idle expiry at the absolute expiry', async () => {
    await runSql(
      fixture.db`INSERT INTO "users" ${fixture.db.insert({
        id: 'user-1',
        email: 'admin@example.com',
        displayName: 'Admin',
      })}`,
    );

    const sessionId = await createUserSession(fixture.db, {
      userId: 'user-1',
      token: 'opaque-token',
      lastIp: '203.0.113.10',
      now: 100,
      idleExpiresAt: 180,
      absoluteExpiresAt: 200,
      loginProvider: 'google',
      providerSubject: 'sub-1',
      providerSessionId: null,
      authTime: null,
    });

    await loadUserForSession(fixture.db, 'opaque-token', 150, 75);

    const refreshed = await runSql(
      Sql.first(
        {
          lastSeenAt: schema.userSessions.fields.lastSeenAt,
          idleExpiresAt: schema.userSessions.fields.idleExpiresAt,
          absoluteExpiresAt: schema.userSessions.fields.absoluteExpiresAt,
        },
        fixture.db`SELECT "user_sessions"."last_seen_at" AS "lastSeenAt", "user_sessions"."idle_expires_at" AS "idleExpiresAt", "user_sessions"."absolute_expires_at" AS "absoluteExpiresAt"
FROM "user_sessions"
WHERE "user_sessions"."id" = ${sessionId}`,
      ),
    );
    expect(refreshed).toEqual({ lastSeenAt: 150, idleExpiresAt: 200, absoluteExpiresAt: 200 });
  });

  it('deletes revoked sessions', async () => {
    await runSql(
      fixture.db`INSERT INTO "users" ${fixture.db.insert({
        id: 'user-1',
        email: 'admin@example.com',
      })}`,
    );

    await createUserSession(fixture.db, {
      userId: 'user-1',
      token: 'opaque-token',
      lastIp: null,
      now: 100,
      idleExpiresAt: 200,
      absoluteExpiresAt: 300,
      loginProvider: 'google',
      providerSubject: 'sub-1',
      providerSessionId: null,
      authTime: null,
    });
    await revokeUserSession(fixture.db, 'opaque-token');

    await expect(loadUserForSession(fixture.db, 'opaque-token', 150, 30)).resolves.toBeNull();
    await expectSessionDeleted(fixture.db, 'opaque-token');
  });

  it('deletes idle-expired sessions instead of loading them', async () => {
    await runSql(
      fixture.db`INSERT INTO "users" ${fixture.db.insert({
        id: 'user-1',
        email: 'admin@example.com',
      })}`,
    );

    await createUserSession(fixture.db, {
      userId: 'user-1',
      token: 'expired-token',
      lastIp: null,
      now: 100,
      idleExpiresAt: 140,
      absoluteExpiresAt: 300,
      loginProvider: 'google',
      providerSubject: 'sub-1',
      providerSessionId: null,
      authTime: null,
    });

    await expect(loadUserForSession(fixture.db, 'expired-token', 150, 30)).resolves.toBeNull();
    await expectSessionDeleted(fixture.db, 'expired-token');
  });

  it('deletes absolute-expired sessions instead of loading them', async () => {
    await runSql(
      fixture.db`INSERT INTO "users" ${fixture.db.insert({
        id: 'user-1',
        email: 'admin@example.com',
      })}`,
    );

    await createUserSession(fixture.db, {
      userId: 'user-1',
      token: 'absolute-expired-token',
      lastIp: null,
      now: 100,
      idleExpiresAt: 300,
      absoluteExpiresAt: 140,
      loginProvider: 'google',
      providerSubject: 'sub-1',
      providerSessionId: null,
      authTime: null,
    });

    await expect(
      loadUserForSession(fixture.db, 'absolute-expired-token', 150, 30),
    ).resolves.toBeNull();
    await expectSessionDeleted(fixture.db, 'absolute-expired-token');
  });

  it('does not load wrong tokens or update lastSeenAt', async () => {
    await runSql(
      fixture.db`INSERT INTO "users" ${fixture.db.insert({
        id: 'user-1',
        email: 'admin@example.com',
      })}`,
    );

    const sessionId = await createUserSession(fixture.db, {
      userId: 'user-1',
      token: 'correct-token',
      lastIp: null,
      now: 100,
      idleExpiresAt: 200,
      absoluteExpiresAt: 300,
      loginProvider: 'google',
      providerSubject: 'sub-1',
      providerSessionId: null,
      authTime: null,
    });
    expect(sessionId).not.toBeNull();
    await expect(loadUserForSession(fixture.db, 'wrong-token', 150, 30)).resolves.toBeNull();
    await expectLastSeenAt(fixture.db, sessionId ?? '', 100);
  });

  it('rejects guarded session creation when users.email changed or identity was unlinked', async () => {
    await runSql(
      fixture.db`INSERT INTO "users" ${fixture.db.insert({
        id: 'user-1',
        email: 'new@example.com',
      })}`,
    );
    await runSql(
      fixture.db`INSERT INTO "user_identities" ${fixture.db.insert({
        id: 'idn-1',
        userId: 'user-1',
        provider: 'okta',
        providerSubject: 'okta-sub-1',
        email: 'old@example.com',
        emailVerified: 1,
        providerClaims: '{}',
        createdAt: 100,
        updatedAt: 100,
      })}`,
    );

    await expect(
      createUserSession(fixture.db, {
        userId: 'user-1',
        token: 'raced-email-token',
        lastIp: null,
        now: 120,
        idleExpiresAt: 220,
        absoluteExpiresAt: 320,
        loginProvider: 'okta',
        providerSubject: 'okta-sub-1',
        providerSessionId: null,
        authTime: 110,
        expectedEmail: 'old@example.com',
        loginStartedAt: 115,
      }),
    ).resolves.toBeNull();
  });

  it('explains a rejected session by its cause, an account change before a provider logout', async () => {
    await runSql(
      fixture.db`INSERT INTO "users" ${fixture.db.insert({ id: 'user-1', email: 'ada@example.com' })}`,
    );
    const input: CreateSessionInput = {
      userId: 'user-1',
      token: 'token',
      lastIp: null,
      now: 1205,
      idleExpiresAt: 2000,
      absoluteExpiresAt: 3000,
      loginProvider: 'auth0',
      providerSubject: 'auth0|1',
      providerSessionId: 'sid-1',
      authTime: 1000,
      expectedEmail: 'Ada@example.com',
      loginStartedAt: 1200,
    };
    await expect(explainRejection(fixture.db, input)).resolves.toBe('identity_unlinked');

    await runSql(
      fixture.db`INSERT INTO "user_identities" ${fixture.db.insert({
        id: 'idn-auth0',
        userId: 'user-1',
        provider: 'auth0',
        providerSubject: 'auth0|1',
        email: 'ada@example.com',
      })}`,
    );
    await expect(explainRejection(fixture.db, input)).resolves.toBe('session_rejected');

    await runWithClient(
      fixture.db,
      IdpLogout.use((idp) =>
        idp.applyAuth0Logout({
          issuer: 'https://tenant.auth0.com/',
          jti: 'jti-1',
          iat: 1100.5,
          exp: 1400.5,
          sid: null,
          sub: 'auth0|1',
          now: 1101,
        }),
      ),
      IdpLogout.layer,
    );
    // The provider session predates the logout, so a login started later is still rejected.
    await expect(createUserSession(fixture.db, input)).resolves.toBeNull();
    await expect(explainRejection(fixture.db, input)).resolves.toBe('provider_logout');
    await expect(createUserSession(fixture.db, { ...input, authTime: 1201 })).resolves.toMatch(
      /^ses_/,
    );

    await expect(
      explainRejection(fixture.db, { ...input, expectedEmail: 'old@example.com' }),
    ).resolves.toBe('email_mismatch');
  });

  it('tells a logout during the login from one that covers the authentication, and reports a deleted user', async () => {
    await runSql(
      fixture.db`INSERT INTO "users" ${fixture.db.insert({ id: 'user-1', email: 'ada@example.com' })}`,
    );
    await runSql(
      fixture.db`INSERT INTO "user_identities" ${fixture.db.insert({
        id: 'idn-okta',
        userId: 'user-1',
        provider: 'okta',
        providerSubject: 'okta-sub-1',
        email: 'ada@example.com',
      })}`,
    );
    const logout = { issuer: 'https://okta.example', jti: 'jti-1', exp: 700, now: 110 };
    await runWithClient(
      fixture.db,
      IdpLogout.use((idp) => idp.claimJti({ ...logout, provider: 'okta' })),
      IdpLogout.layer,
    );
    const target = { userId: 'user-1', subjectFormat: 'email' as const };
    await runWithClient(
      fixture.db,
      IdpLogout.use((idp) => idp.bindJtiTarget({ ...logout, provider: 'okta', target })),
      IdpLogout.layer,
    );
    await runWithClient(
      fixture.db,
      IdpLogout.use((idp) =>
        idp.applyOktaRevocation({ ...logout, ...target, revokeRegistryTokens: false }),
      ),
      IdpLogout.layer,
    );

    const input: CreateSessionInput = {
      userId: 'user-1',
      token: 'token',
      lastIp: null,
      now: 125,
      idleExpiresAt: 2000,
      absoluteExpiresAt: 3000,
      loginProvider: 'okta',
      providerSubject: 'okta-sub-1',
      providerSessionId: null,
      authTime: 120,
      expectedEmail: 'ada@example.com',
      loginStartedAt: 100,
    };
    await expect(createUserSession(fixture.db, input)).resolves.toBeNull();
    await expect(explainRejection(fixture.db, input)).resolves.toBe('logout_during_login');
    await expect(explainRejection(fixture.db, { ...input, authTime: 105 })).resolves.toBe(
      'provider_logout',
    );
    // Starting again reuses the same provider authentication.
    await expect(
      createUserSession(fixture.db, { ...input, now: 127, loginStartedAt: 126 }),
    ).resolves.toMatch(/^ses_/);

    await runSql(fixture.db`DELETE FROM "users" WHERE "users"."id" = ${'user-1'}`);
    await expect(createUserSession(fixture.db, input)).resolves.toBeNull();
    await expect(explainRejection(fixture.db, input)).resolves.toBe('unknown_user');
  });

  it('rejects in-flight session creation after Okta Universal Logout or Auth0 Back-Channel Logout', async () => {
    await runSql(
      fixture.db`INSERT INTO "users" ${fixture.db.insert({
        id: 'user-1',
        email: 'ada@example.com',
      })}`,
    );
    await runSql(
      fixture.db`INSERT INTO "user_identities" ${fixture.db.insert({
        id: 'idn-okta',
        userId: 'user-1',
        provider: 'okta',
        providerSubject: 'okta-sub-1',
        email: 'ada@example.com',
        emailVerified: 1,
        providerClaims: '{}',
        createdAt: 100,
        updatedAt: 100,
      })}`,
    );
    await runSql(
      fixture.db`INSERT INTO "user_identities" ${fixture.db.insert({
        id: 'idn-auth0',
        userId: 'user-1',
        provider: 'auth0',
        providerSubject: 'auth0|1',
        email: 'ada@example.com',
        emailVerified: 1,
        providerClaims: '{}',
        createdAt: 100,
        updatedAt: 100,
      })}`,
    );

    // Completed Okta Universal Logout at t = 1000
    await runWithClient(
      fixture.db,
      IdpLogout.use((idp) =>
        idp.claimJti({
          provider: 'okta',
          issuer: 'https://okta.example',
          jti: 'jti-1',
          exp: 1600,
          now: 1000,
        }),
      ),
      IdpLogout.layer,
    );
    await runWithClient(
      fixture.db,
      IdpLogout.use((idp) =>
        idp.bindJtiTarget({
          provider: 'okta',
          issuer: 'https://okta.example',
          jti: 'jti-1',
          target: { userId: 'user-1', subjectFormat: 'email' },
        }),
      ),
      IdpLogout.layer,
    );
    await runWithClient(
      fixture.db,
      IdpLogout.use((idp) =>
        idp.applyOktaRevocation({
          issuer: 'https://okta.example',
          jti: 'jti-1',
          exp: 1600,
          userId: 'user-1',
          subjectFormat: 'email',
          revokeRegistryTokens: false,
          now: 1000,
        }),
      ),
      IdpLogout.layer,
    );

    // In-flight Okta login started at t = 995 must be rejected.
    await expect(
      createUserSession(fixture.db, {
        userId: 'user-1',
        token: 'okta-inflight',
        lastIp: null,
        now: 1005,
        idleExpiresAt: 2000,
        absoluteExpiresAt: 3000,
        loginProvider: 'okta',
        providerSubject: 'okta-sub-1',
        providerSessionId: null,
        authTime: 990,
        expectedEmail: 'ada@example.com',
        loginStartedAt: 995,
      }),
    ).resolves.toBeNull();

    // Fresh Okta login started after logout at t = 1010 with fresh authTime succeeds.
    await expect(
      createUserSession(fixture.db, {
        userId: 'user-1',
        token: 'okta-fresh',
        lastIp: null,
        now: 1015,
        idleExpiresAt: 2000,
        absoluteExpiresAt: 3000,
        loginProvider: 'okta',
        providerSubject: 'okta-sub-1',
        providerSessionId: null,
        authTime: 1010,
        expectedEmail: 'ada@example.com',
        loginStartedAt: 1010,
      }),
    ).resolves.toMatch(/^ses_/);

    // Completed Auth0 Back-Channel Logout for sid-revoked at t = 1100
    await runWithClient(
      fixture.db,
      IdpLogout.use((idp) =>
        idp.applyAuth0Logout({
          issuer: 'https://tenant.auth0.com/',
          jti: 'auth0-jti-1',
          iat: 1100,
          exp: 1400,
          sid: 'sid-revoked',
          sub: 'auth0|1',
          now: 1100,
        }),
      ),
      IdpLogout.layer,
    );

    // In-flight Auth0 callback carrying the revoked sid must be rejected.
    await expect(
      createUserSession(fixture.db, {
        userId: 'user-1',
        token: 'auth0-revoked-sid',
        lastIp: null,
        now: 1105,
        idleExpiresAt: 2000,
        absoluteExpiresAt: 3000,
        loginProvider: 'auth0',
        providerSubject: 'auth0|1',
        providerSessionId: 'sid-revoked',
        authTime: 1095,
        expectedEmail: 'ada@example.com',
        loginStartedAt: 1095,
      }),
    ).resolves.toBeNull();

    // Fresh Auth0 login with a new sid after logout succeeds.
    await expect(
      createUserSession(fixture.db, {
        userId: 'user-1',
        token: 'auth0-fresh-sid',
        lastIp: null,
        now: 1110,
        idleExpiresAt: 2000,
        absoluteExpiresAt: 3000,
        loginProvider: 'auth0',
        providerSubject: 'auth0|1',
        providerSessionId: 'sid-fresh',
        authTime: 1105,
        expectedEmail: 'ada@example.com',
        loginStartedAt: 1105,
      }),
    ).resolves.toMatch(/^ses_/);
  });
});

async function expectLastSeenAt(db: DatabaseClient, sessionId: string, lastSeenAt: number) {
  const row = await runSql(
    Sql.first(
      { lastSeenAt: schema.userSessions.fields.lastSeenAt },
      db`SELECT "user_sessions"."last_seen_at" AS "lastSeenAt"
FROM "user_sessions"
WHERE "user_sessions"."id" = ${sessionId}`,
    ),
  );
  expect(row).toEqual({ lastSeenAt });
}

async function expectSessionDeleted(db: DatabaseClient, token: string) {
  const sessionIdHash = await hashSessionId(token);
  const row = await runSql(
    Sql.first(
      { id: schema.userSessions.fields.id },
      db`SELECT "user_sessions"."id"
FROM "user_sessions"
WHERE "user_sessions"."session_id" = ${sessionIdHash}`,
    ),
  );
  expect(row).toBeUndefined();
}

import { beforeAll, describe, expect, it } from 'vite-plus/test';

import * as Sql from '../../sql.ts';
import { runSql } from '../../test/client.ts';
import { applySchemaMigrations, db, seedUser, uniqueName } from '../../test/test-utils.ts';
import { userSessions } from './index.ts';

describe('user sessions schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the user_sessions table', () => {
    expect(userSessions.tableName).toBe('user_sessions');
  });

  it('stores opaque dashboard sessions', async () => {
    const user = await seedUser();
    const id = uniqueName('session');
    const idleExpiresAt = Math.floor(Date.now() / 1000) + 1800;
    const absoluteExpiresAt = Math.floor(Date.now() / 1000) + 3600;
    await runSql(
      db()`INSERT INTO "user_sessions" ${db().insert({
        id,
        userId: user.id,
        sessionId: `session-id-${id}`,
        lastIp: '203.0.113.1',
        idleExpiresAt,
        absoluteExpiresAt,
      })}`,
    );

    const row = await runSql(
      Sql.first(
        {
          sessionId: userSessions.fields.sessionId,
          lastIp: userSessions.fields.lastIp,
          lastSeenAt: userSessions.fields.lastSeenAt,
          idleExpiresAt: userSessions.fields.idleExpiresAt,
          absoluteExpiresAt: userSessions.fields.absoluteExpiresAt,
        },
        db()`SELECT "user_sessions"."session_id" AS "sessionId",
  "user_sessions"."last_ip" AS "lastIp",
  "user_sessions"."last_seen_at" AS "lastSeenAt",
  "user_sessions"."idle_expires_at" AS "idleExpiresAt",
  "user_sessions"."absolute_expires_at" AS "absoluteExpiresAt"
FROM "user_sessions"
WHERE "user_sessions"."id" = ${id}`,
      ),
    );
    expect(row).toEqual({
      sessionId: `session-id-${id}`,
      lastIp: '203.0.113.1',
      lastSeenAt: expect.any(Number),
      idleExpiresAt,
      absoluteExpiresAt,
    });
  });

  it('enforces unique session ids and cascades on user delete', async () => {
    const user = await seedUser();
    const id = uniqueName('session-cascade');
    await runSql(
      db()`INSERT INTO "user_sessions" ${db().insert({
        id,
        userId: user.id,
        sessionId: `session-id-${id}`,
        idleExpiresAt: 9_999_999_998,
        absoluteExpiresAt: 9_999_999_999,
      })}`,
    );

    await expect(
      runSql(
        db()`INSERT INTO "user_sessions" ${db().insert({
          id: `${id}-duplicate`,
          userId: user.id,
          sessionId: `session-id-${id}`,
          idleExpiresAt: 9_999_999_998,
          absoluteExpiresAt: 9_999_999_999,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await runSql(db()`DELETE FROM "users"
WHERE "users"."id" = ${user.id}`);

    const row = await runSql(
      Sql.readFirst(
        userSessions,
        db()`SELECT *
FROM "user_sessions"
WHERE "user_sessions"."id" = ${id}`,
      ),
    );
    expect(row).toBeUndefined();
  });

  it('stores provider logout correlation fields and defaults them to null', async () => {
    const user = await seedUser();
    const id = uniqueName('session-provider');
    const base = {
      userId: user.id,
      idleExpiresAt: 9_999_999_998,
      absoluteExpiresAt: 9_999_999_999,
    };
    await runSql(
      db()`INSERT INTO "user_sessions" ${db().insert({
        ...base,
        id,
        sessionId: `session-id-${id}`,
        loginProvider: 'auth0',
        providerSubject: 'auth0|1',
        providerSessionId: 'sid-1',
        authTime: 1_700_000_000,
      })}`,
    );
    await runSql(
      db()`INSERT INTO "user_sessions" ${db().insert({ ...base, id: `${id}-plain`, sessionId: `session-id-${id}-plain` })}`,
    );

    expect(
      await runSql(
        Sql.first(
          {
            loginProvider: userSessions.fields.loginProvider,
            providerSubject: userSessions.fields.providerSubject,
            providerSessionId: userSessions.fields.providerSessionId,
            authTime: userSessions.fields.authTime,
          },
          db()`SELECT "user_sessions"."login_provider" AS "loginProvider",
  "user_sessions"."provider_subject" AS "providerSubject",
  "user_sessions"."provider_session_id" AS "providerSessionId",
  "user_sessions"."auth_time" AS "authTime"
FROM "user_sessions"
WHERE "user_sessions"."id" = ${id}`,
        ),
      ),
    ).toEqual({
      loginProvider: 'auth0',
      providerSubject: 'auth0|1',
      providerSessionId: 'sid-1',
      authTime: 1_700_000_000,
    });
    expect(
      await runSql(
        Sql.first(
          {
            loginProvider: userSessions.fields.loginProvider,
            providerSubject: userSessions.fields.providerSubject,
            providerSessionId: userSessions.fields.providerSessionId,
            authTime: userSessions.fields.authTime,
          },
          db()`SELECT "user_sessions"."login_provider" AS "loginProvider",
  "user_sessions"."provider_subject" AS "providerSubject",
  "user_sessions"."provider_session_id" AS "providerSessionId",
  "user_sessions"."auth_time" AS "authTime"
FROM "user_sessions"
WHERE "user_sessions"."id" = ${`${id}-plain`}`,
        ),
      ),
    ).toEqual({
      loginProvider: null,
      providerSubject: null,
      providerSessionId: null,
      authTime: null,
    });
  });

  it('rejects unknown login providers', async () => {
    const user = await seedUser();
    const id = uniqueName('session-bad-provider');
    await expect(
      runSql(db()`INSERT INTO "user_sessions" ("id", "user_id", "session_id", "idle_expires_at", "absolute_expires_at", "login_provider")
VALUES (${id}, ${user.id}, ${`session-id-${id}`}, ${9_999_999_998}, ${9_999_999_999}, ${'entra'})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });
});

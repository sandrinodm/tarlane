import { RecordedLogs, runWithLayer, testServices } from '@/test/runtime.ts';
import * as schema from '@tarlane/db';
import { Database, DatabaseError } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { Cause, Effect, Exit, Layer } from 'effect';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import type { RegistryManagementFixture } from '../../test/test-utils.ts';

import { createRegistryManagementFixture, seedRegistryUser } from '../../test/test-utils.ts';
import { CookieJar } from '../runtime/request.server.ts';
import { AuditLogs } from '../services/audit-logs.service.ts';
import { peekSessionUser, Sessions } from '../services/sessions.service.ts';
import { deriveSecretKey } from './keys.server.ts';
import { logout } from './logout.server.ts';
import { signSessionData } from './session.server.ts';

const secret = 'x'.repeat(32);
const sessionCookieAttributes = { httpOnly: true, path: '/', sameSite: 'lax', secure: true };

/**
 * Builds the `__Host-tarlane_auth` cookie value the session service accepts.
 */
async function sessionCookie(sessionId: string): Promise<string> {
  return signSessionData({ sessionId }, await deriveSecretKey(secret, 'session-cookie', 'HMAC'));
}

/**
 * Wraps a test services layer so `Database`, `Sessions`, and `AuditLogs` fail for matching query
 * operations.
 */
function withFailingDbLayer(
  base: ReturnType<typeof testServices>,
  shouldFail: (operation: string) => boolean,
) {
  const failingDatabase = Layer.effect(
    Database,
    Effect.map(Database, (database) =>
      Database.of({
        ...database,
        query: (operation, run) =>
          shouldFail(operation)
            ? Effect.fail(new DatabaseError({ operation, cause: new Error('d1 unavailable') }))
            : database.query(operation, run),
      }),
    ),
  );
  const overridden = Layer.mergeAll(Layer.fresh(Sessions.layer), Layer.fresh(AuditLogs.layer)).pipe(
    Layer.provideMerge(failingDatabase),
    Layer.provide(base),
  );
  return Layer.merge(base, overridden);
}

describe('dashboard logout', () => {
  let fixture: RegistryManagementFixture;

  /**
   * Services over the fixture database with the given request cookies, plus any overriding layer.
   */
  function servicesFor(
    cookies: Record<string, string>,
    db: RegistryManagementFixture['db'] = fixture.db,
  ) {
    return testServices({ db, cookies, env: { SESSION_SECRET: secret } });
  }

  /**
   * Runs the logout and returns the response with the cookie writes and the log entries.
   */
  async function runLogout(cookies: Record<string, string>) {
    return runWithLayer(
      Effect.gen(function* () {
        const response = yield* logout();
        return {
          response,
          written: (yield* CookieJar).written,
          logs: (yield* RecordedLogs).entries,
        };
      }),
      servicesFor(cookies),
    );
  }

  /**
   * Stores a session for the user and returns its cookie.
   */
  async function seedSession(token: string, idleExpiresAt = 4_000_000_000) {
    await runWithLayer(
      Sessions.use((sessions) =>
        sessions.create({
          userId: 'user-1',
          token,
          lastIp: null,
          now: 100,
          idleExpiresAt,
          absoluteExpiresAt: 4_000_000_000,
          loginProvider: 'github',
          providerSubject: 'subject',
          providerSessionId: null,
          authTime: null,
        }),
      ),
      servicesFor({}),
    );

    return { '__Host-tarlane_auth': await sessionCookie(token) };
  }

  /**
   * Counts the stored dashboard sessions.
   */
  async function sessionCount() {
    return (
      await runSql(
        Sql.readRows(
          schema.userSessions,
          fixture.db`SELECT *
FROM "user_sessions"`,
        ),
      )
    ).length;
  }

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    await seedRegistryUser(fixture.db, { id: 'user-1', email: 'user@example.com', role: 'member' });
  });

  afterEach(() => {
    fixture.close();
  });

  it('answers 302 to /login and clears the cookie when there is no session', async () => {
    const { response, written } = await runLogout({});
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/login');
    expect(written).toEqual([
      {
        action: 'delete',
        name: '__Host-tarlane_auth',
        value: undefined,
        options: sessionCookieAttributes,
      },
    ]);
    expect(
      await runSql(
        Sql.readRows(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"`,
        ),
      ),
    ).toEqual([]);
  });

  it('revokes the session row named by the cookie, clears the cookie and audits the logout', async () => {
    const cookies = await seedSession('token-1');
    expect(await sessionCount()).toBe(1);

    const { response, written } = await runLogout(cookies);
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/login');
    expect(written.map((write) => [write.action, write.name])).toEqual([
      ['delete', '__Host-tarlane_auth'],
    ]);
    expect(await sessionCount()).toBe(0);
    const [event] = await runSql(
      Sql.readRows(
        schema.auditLogs,
        fixture.db`SELECT *
FROM "audit_logs"`,
      ),
    );
    expect(event).toMatchObject({
      eventType: 'auth.logout',
      actorUserId: 'user-1',
      actorLabel: 'user@example.com',
      targetId: 'user-1',
    });
  });

  it('revokes an expired session without auditing it', async () => {
    const cookies = await seedSession('token-1', 1000);
    const { response } = await runLogout(cookies);
    expect(response.headers.get('Location')).toBe('/login');
    expect(await sessionCount()).toBe(0);
    expect(
      await runSql(
        Sql.readRows(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"`,
        ),
      ),
    ).toEqual([]);
  });

  it('keeps other sessions of the user', async () => {
    const cookies = await seedSession('token-1');
    await seedSession('token-2');

    await runLogout(cookies);

    expect(await sessionCount()).toBe(1);
  });

  it('does not touch any session for a cookie with a bad signature', async () => {
    const cookies = await seedSession('token-1');
    const forged = { '__Host-tarlane_auth': `${cookies['__Host-tarlane_auth']}x` };
    const { response, written } = await runLogout(forged);
    expect(response.headers.get('Location')).toBe('/login');
    expect(written).toHaveLength(1);
    expect(await sessionCount()).toBe(1);
  });

  it('still logs out when the audit write fails, and logs the failure', async () => {
    const cookies = await seedSession('token-1');
    const { response, logs } = await runWithLayer(
      Effect.gen(function* () {
        const result = yield* logout();
        return { response: result, logs: (yield* RecordedLogs).entries };
      }),
      withFailingDbLayer(servicesFor(cookies), (operation) => operation.startsWith('auditLogs.')),
    );
    expect(response.headers.get('Location')).toBe('/login');
    expect(await sessionCount()).toBe(0);
    expect(logs.map((entry) => entry.event)).toContain('auth.audit_log.failed');
  });

  it('still revokes the session and clears the cookie when the audit lookup fails', async () => {
    const cookies = await seedSession('token-1');
    const { response, written, logs } = await runWithLayer(
      Effect.gen(function* () {
        const result = yield* logout();
        return {
          response: result,
          written: (yield* CookieJar).written,
          logs: (yield* RecordedLogs).entries,
        };
      }),
      withFailingDbLayer(
        servicesFor(cookies),
        (operation) => operation === 'userSessions.peekByToken',
      ),
    );
    expect(response.headers.get('Location')).toBe('/login');
    expect(written.map((write) => write.action)).toEqual(['delete']);
    expect(await sessionCount()).toBe(0);
    expect(logs.map((entry) => entry.event)).toContain('auth.logout.audit_lookup_failed');
    expect(
      await runSql(
        Sql.readRows(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"`,
        ),
      ),
    ).toEqual([]);
    // The lookup failure is logged with sanitized fields only, not the raw cause and its query
    // parameters.
    const lookup = logs.find((entry) => entry.event === 'auth.logout.audit_lookup_failed');
    expect(lookup?.error).toBeUndefined();
    expect(lookup?.annotations).toMatchObject({
      errorTag: 'DatabaseError',
      errorMessage: 'DatabaseError failed',
      operation: 'userSessions.peekByToken',
    });
    expect(JSON.stringify(lookup)).not.toContain(
      createHash('sha256').update('token-1').digest('hex'),
    );
  });

  it('stops without revoking when the audit lookup is interrupted', async () => {
    const cookies = await seedSession('token-1');
    const exit = await runWithLayer(
      Effect.exit(
        Effect.gen(function* () {
          const database = yield* Database;
          return yield* logout().pipe(
            Effect.provideService(
              Database,
              Database.of({
                ...database,
                query: (operation, run) =>
                  operation === 'userSessions.peekByToken'
                    ? Effect.interrupt
                    : database.query(operation, run),
              }),
            ),
          );
        }),
      ),
      servicesFor(cookies),
    );
    expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
    expect(await sessionCount()).toBe(1);
  });

  it('keeps the cookie when the revocation fails, so the logout can be retried', async () => {
    const cookies = await seedSession('token-1');
    const jars: Array<{ written: ReadonlyArray<{ action: string }> }> = [];

    const exit = await runWithLayer(
      Effect.exit(
        Effect.gen(function* () {
          jars.push(yield* CookieJar);

          return yield* logout();
        }),
      ),
      withFailingDbLayer(servicesFor(cookies), (operation) => operation === 'userSessions.delete'),
    );
    // The failure is a defect: the route answers 500, the session survives and no cookie deletion
    // was written.
    expect(Exit.isFailure(exit)).toBe(true);
    expect(jars[0]?.written).toEqual([]);
    expect(await sessionCount()).toBe(1);
    // Reading the audit user did not extend the session either.
    const [kept] = await runSql(
      Sql.readRows(
        schema.userSessions,
        fixture.db`SELECT *
FROM "user_sessions"`,
      ),
    );
    expect(kept).toMatchObject({ idleExpiresAt: 4_000_000_000, lastSeenAt: 100 });

    const retry = await runLogout(cookies);
    expect(retry.response.headers.get('Location')).toBe('/login');
    expect(await sessionCount()).toBe(0);
  });

  it('reads the audit user without touching the session', async () => {
    await seedSession('token-1', 1_000_000);
    const before = await runSql(
      Sql.readRows(
        schema.userSessions,
        fixture.db`SELECT *
FROM "user_sessions"`,
      ),
    );

    const user = await runWithLayer(peekSessionUser('token-1', 500), servicesFor({}));
    expect(user).toMatchObject({ userId: 'user-1', email: 'user@example.com' });
    expect(
      await runSql(
        Sql.readRows(
          schema.userSessions,
          fixture.db`SELECT *
FROM "user_sessions"`,
        ),
      ),
    ).toEqual(before);
    expect(await runWithLayer(peekSessionUser('token-1', 2_000_000), servicesFor({}))).toBeNull();
  });
});

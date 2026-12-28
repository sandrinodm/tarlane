import type { RegistryManagementFixture, RegistryManagementTestDb } from '@/test/test-utils.ts';

import { runTest } from '@/test/runtime.ts';
import { createRegistryManagementFixture, seedRegistryUser, seedRows } from '@/test/test-utils.ts';
import * as schema from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { Effect, Schema } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import {
  createUserHandler,
  createUserTokenHandler,
  deleteUserHandler,
  getUserDetailHandler,
  getUserManagementHandler,
  revokeUserSessionHandler,
  revokeUserTokenHandler,
  updateUserProfileHandler,
  updateUserRoleHandler,
} from './operations.server.ts';

const parseJsonObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

const serverFunctionMocks = {
  user: {
    id: 'operator-a',
    email: 'operator@example.com',
    displayName: null,
    role: 'admin' as 'admin' | 'member',
  },
};

describe('user management functions', () => {
  let fixture: RegistryManagementFixture;
  let db: RegistryManagementTestDb;

  /**
   * Runs a handler as the signed-in user against the current in-memory database.
   */
  const run = <A>(effect: Parameters<typeof runTest<A>>[0]) =>
    runTest(effect, { db: fixture.db, user: { ...serverFunctionMocks.user } });
  const getUserManagement = () => run(getUserManagementHandler());
  const createUser = (input: { data: unknown }) => run(createUserHandler(input.data));
  const updateUserProfile = (input: { data: unknown }) => run(updateUserProfileHandler(input.data));
  const updateUserRole = (input: { data: unknown }) => run(updateUserRoleHandler(input.data));
  const deleteUser = (input: { data: unknown }) => run(deleteUserHandler(input.data));
  const revokeUserSession = (input: { data: unknown }) => run(revokeUserSessionHandler(input.data));
  const revokeUserToken = (input: { data: unknown }) => run(revokeUserTokenHandler(input.data));
  const createUserToken = (input: { data: unknown }) => run(createUserTokenHandler(input.data));

  /**
   * Reads the stored email of a user and counts every session, identity and audit row.
   */
  const accountState = (userId: string) => ({
    email: fixture.sqliteDb.prepare('SELECT email FROM users WHERE id = ?').get(userId)?.email,
    sessions: fixture.sqliteDb.prepare('SELECT count(*) AS n FROM user_sessions').get()?.n,
    identities: fixture.sqliteDb.prepare('SELECT count(*) AS n FROM user_identities').get()?.n,
    audits: fixture.sqliteDb.prepare('SELECT count(*) AS n FROM audit_logs').get()?.n,
  });

  beforeEach(() => {
    fixture = createRegistryManagementFixture();
    db = fixture.db;
  });

  afterEach(() => {
    fixture.close();
    vi.useRealTimers();
    serverFunctionMocks.user.role = 'admin';
  });

  it("hides other users' provider claims and session IPs from members", async () => {
    serverFunctionMocks.user.role = 'member';
    await runSql(
      db.batch(
        [
          { id: 'operator-a', email: 'operator@example.com', role: 'member' },
          { id: 'user-a', email: 'a@example.com' },
        ].map((record) => db`INSERT INTO "users" ${db.insert(record)}`),
      ),
    );
    await runSql(
      db`INSERT INTO "user_identities" ${db.insert({
        id: 'identity-a',
        userId: 'user-a',
        provider: 'google',
        providerSubject: 'google-subject-a',
        email: 'a@example.com',
        emailVerified: 1,
        providerClaims: '{"hd":"example.com"}',
        createdAt: 11,
        updatedAt: 21,
      })}`,
    );
    await runSql(
      db.batch(
        [
          {
            id: 'session-a',
            userId: 'user-a',
            sessionId: 'opaque-a',
            lastIp: '203.0.113.10',
            createdAt: 100,
            lastSeenAt: 100,
            idleExpiresAt: 9_999_999_999,
            absoluteExpiresAt: 9_999_999_999,
          },
          {
            id: 'session-own',
            userId: 'operator-a',
            sessionId: 'opaque-own',
            lastIp: '198.51.100.7',
            createdAt: 100,
            lastSeenAt: 100,
            idleExpiresAt: 9_999_999_999,
            absoluteExpiresAt: 9_999_999_999,
          },
        ].map((record) => db`INSERT INTO "user_sessions" ${db.insert(record)}`),
      ),
    );

    const snapshot = await getUserManagement();
    const other = snapshot.users.find((user) => user.id === 'user-a');
    const own = snapshot.users.find((user) => user.id === 'operator-a');

    expect(other?.identities[0]).toMatchObject({
      providerSubject: '',
      providerClaims: '{}',
      email: 'a@example.com',
    });
    expect(other?.sessions[0]?.lastIp).toBeNull();
    expect(own?.sessions[0]?.lastIp).toBe('198.51.100.7');
  });

  it('lists users with linked identities and session status without exposing opaque session tokens', async () => {
    await runSql(
      db.batch(
        [
          {
            id: 'user-a',
            email: 'a@example.com',
            displayName: 'Alice',
            createdAt: 10,
            updatedAt: 20,
          },
          {
            id: 'user-b',
            email: 'b@example.com',
            displayName: null,
            createdAt: 30,
            updatedAt: 40,
          },
        ].map((record) => db`INSERT INTO "users" ${db.insert(record)}`),
      ),
    );
    await runSql(
      db`INSERT INTO "user_identities" ${db.insert({
        id: 'identity-a',
        userId: 'user-a',
        provider: 'google',
        providerSubject: 'google-subject-a',
        email: 'a@example.com',
        emailVerified: 1,
        providerClaims: '{"hd":"example.com"}',
        createdAt: 11,
        updatedAt: 21,
      })}`,
    );
    await runSql(
      db.batch(
        [
          {
            id: 'session-active',
            userId: 'user-a',
            sessionId: 'opaque-active-token',
            lastIp: '203.0.113.10',
            createdAt: 100,
            lastSeenAt: 145,
            idleExpiresAt: 200,
            absoluteExpiresAt: 300,
          },
          {
            id: 'session-expired',
            userId: 'user-a',
            sessionId: 'opaque-expired-token',
            lastIp: null,
            createdAt: 80,
            lastSeenAt: 90,
            idleExpiresAt: 120,
            absoluteExpiresAt: 300,
          },
        ].map((record) => db`INSERT INTO "user_sessions" ${db.insert(record)}`),
      ),
    );
    await runSql(
      db`INSERT INTO "npm_tokens" ${db.insert({
        id: 'token-a',
        name: 'Alice token',
        tokenPrefix: 'prefix-token-a',
        tokenHash: 'hash-token-a',
        tokenMask: 'npm_tok...ken-a',
        ownerUserId: 'user-a',
        kind: 'automation',
        readonly: 1,
        createdAt: 130,
        updatedAt: 130,
      })}`,
    );
    await runSql(
      db`INSERT INTO "npm_token_scopes" ${db.insert({
        tokenId: 'token-a',
        entity: 'package',
        action: 'read',
        target: '@scope/pkg',
        createdAt: 130,
      })}`,
    );

    vi.useFakeTimers();
    vi.setSystemTime(new Date(150_000));

    const snapshot = await getUserManagement();
    expect(snapshot.users).toHaveLength(2);
    expect(snapshot.users[0]).toMatchObject({
      id: 'user-b',
      email: 'b@example.com',
      identityCount: 0,
      activeSessionCount: 0,
      lastSeenAt: null,
    });
    expect(snapshot.users[1]).toMatchObject({
      id: 'user-a',
      email: 'a@example.com',
      identityCount: 1,
      activeSessionCount: 1,
      lastSeenAt: 145,
    });
    expect(snapshot.users[1]?.identities).toEqual([
      {
        id: 'identity-a',
        provider: 'google',
        providerSubject: 'google-subject-a',
        email: 'a@example.com',
        emailVerified: true,
        providerClaims: '{"hd":"example.com"}',
        createdAt: 11,
        updatedAt: 21,
      },
    ]);
    expect(snapshot.users[1]?.sessions).toEqual([
      {
        id: 'session-active',
        lastIp: '203.0.113.10',
        createdAt: 100,
        lastSeenAt: 145,
        idleExpiresAt: 200,
        absoluteExpiresAt: 300,
        status: 'active',
      },
      {
        id: 'session-expired',
        lastIp: null,
        createdAt: 80,
        lastSeenAt: 90,
        idleExpiresAt: 120,
        absoluteExpiresAt: 300,
        status: 'expired',
      },
    ]);
    expect(snapshot.users[1]?.tokens).toEqual([
      {
        id: 'token-a',
        name: 'Alice token',
        description: null,
        mask: 'npm_tok...ken-a',
        kind: 'automation',
        readonly: true,
        revokedAt: null,
        expiresAt: null,
        lastUsedAt: null,
        grants: ['package:read:@scope/pkg'],
        createdAt: 130,
      },
    ]);
    expect(JSON.stringify(snapshot)).not.toContain('opaque-active-token');
  });

  it('keeps workload oidc_session tokens from crowding out user tokens', async () => {
    await runSql(
      db`INSERT INTO "users" ${db.insert({ id: 'user-a', email: 'a@example.com', createdAt: 1, updatedAt: 1 })}`,
    );
    await runSql(
      db`INSERT INTO "npm_tokens" ${db.insert({
        id: 'token-user',
        name: 'Old user token',
        tokenPrefix: 'prefix-user',
        tokenHash: 'hash-user',
        tokenMask: 'npm_tok...user',
        ownerUserId: 'user-a',
        kind: 'automation',
        createdAt: 1,
        updatedAt: 1,
      })}`,
    );
    await seedRows(
      db,
      'npm_tokens',
      Array.from({ length: 520 }, (_, index) => ({
        id: `token-oidc-${index}`,
        name: `oidc ${index}`,
        tokenPrefix: `prefix-oidc-${index}`,
        tokenHash: `hash-oidc-${index}`,
        tokenMask: 'npm_tok...oidc',
        ownerUserId: null,
        kind: 'oidc_session' as const,
        createdAt: 1000 + index,
        updatedAt: 1000 + index,
      })),
    );

    const snapshot = await getUserManagement();
    expect(snapshot.users[0]?.tokens.map((token) => token.id)).toEqual(['token-user']);
  });

  it('creates, updates, and deletes users with canonical profile values', async () => {
    await runSql(
      db`INSERT INTO "users" ${db.insert({
        id: 'operator-a',
        email: 'operator@example.com',
        role: 'admin',
      })}`,
    );
    const created = await createUser({
      data: {
        email: ' New.Admin@Example.com ',
        displayName: ' New Admin ',
      },
    });
    expect(created.id).toMatch(/^usr_[A-Za-z0-9]{21}$/);
    const createdRow = await runSql(
      Sql.first(
        { id: schema.users.fields.id, email: schema.users.fields.email },
        db`SELECT "users"."id", "users"."email"
FROM "users"
WHERE "users"."email" = ${'new.admin@example.com'}`,
      ),
    );
    expect(createdRow).toEqual({ id: created.id, email: 'new.admin@example.com' });

    await updateUserProfile({
      data: {
        userId: created.id,
        email: 'Renamed.Admin@Example.com',
        displayName: '',
      },
    });
    const updated = await runSql(
      Sql.first(
        {
          email: schema.users.fields.email,
          displayName: schema.users.fields.displayName,
        },
        db`SELECT "users"."email", "users"."display_name" AS "displayName"
FROM "users"
WHERE "users"."id" = ${created.id}`,
      ),
    );
    expect(updated).toEqual({ email: 'renamed.admin@example.com', displayName: null });

    await deleteUser({ data: { userId: created.id } });
    const deleted = await runSql(
      Sql.first(
        { id: schema.users.fields.id },
        db`SELECT "users"."id"
FROM "users"
WHERE "users"."email" = ${'renamed.admin@example.com'}`,
      ),
    );
    expect(deleted).toBeUndefined();

    const auditRows = await runSql(
      Sql.rows(
        {
          eventType: schema.auditLogs.fields.eventType,
          actorUserId: schema.auditLogs.fields.actorUserId,
          actorLabel: schema.auditLogs.fields.actorLabel,
          targetType: schema.auditLogs.fields.targetType,
          targetId: schema.auditLogs.fields.targetId,
          payloadJson: schema.auditLogs.fields.payloadJson,
        },
        db`SELECT "audit_logs"."event_type" AS "eventType",
  "audit_logs"."actor_user_id" AS "actorUserId",
  "audit_logs"."actor_label" AS "actorLabel",
  "audit_logs"."target_type" AS "targetType",
  "audit_logs"."target_id" AS "targetId",
  "audit_logs"."payload_json" AS "payloadJson"
FROM "audit_logs"`,
      ),
    );
    expect(auditRows).toEqual(
      expect.arrayContaining([
        {
          eventType: 'user.create',
          actorUserId: 'operator-a',
          actorLabel: 'operator@example.com',
          targetType: 'user',
          targetId: created.id,
          payloadJson: JSON.stringify({
            email: 'new.admin@example.com',
            displayName: 'New Admin',
            role: 'member',
          }),
        },
        {
          eventType: 'user.update',
          actorUserId: 'operator-a',
          actorLabel: 'operator@example.com',
          targetType: 'user',
          targetId: created.id,
          payloadJson: JSON.stringify({
            previous: { email: 'new.admin@example.com', displayName: 'New Admin' },
            next: { email: 'renamed.admin@example.com', displayName: null },
          }),
        },
        {
          eventType: 'user.delete',
          actorUserId: 'operator-a',
          actorLabel: 'operator@example.com',
          targetType: 'user',
          targetId: created.id,
          payloadJson: JSON.stringify({
            email: 'renamed.admin@example.com',
            displayName: null,
            cascades: [
              'identities',
              'sessions',
              'tokens',
              'docker_credentials',
              'publish_grants',
              'docker_repository_grants',
            ],
          }),
        },
      ]),
    );
  });

  it('rejects profile updates for missing users', async () => {
    await expect(
      updateUserProfile({
        data: {
          userId: 'missing-user',
          email: 'missing@example.com',
          displayName: 'Missing User',
        },
      }),
    ).rejects.toThrow('User was not found');

    await expect(
      runSql(
        Sql.readRows(
          schema.auditLogs,
          db`SELECT *
FROM "audit_logs"`,
        ),
      ),
    ).resolves.toEqual([]);
  });

  it('rejects deleting the active operator user', async () => {
    await runSql(
      db`INSERT INTO "users" ${db.insert({
        id: 'operator-a',
        email: 'operator@example.com',
        displayName: 'Operator',
      })}`,
    );

    await expect(deleteUser({ data: { userId: 'operator-a' } })).rejects.toThrow(
      'You cannot delete your own user from the active session.',
    );

    await expect(
      runSql(
        Sql.readRows(
          schema.users,
          db`SELECT *
FROM "users"`,
        ),
      ),
    ).resolves.toHaveLength(1);
    await expect(
      runSql(
        Sql.readRows(
          schema.auditLogs,
          db`SELECT *
FROM "audit_logs"`,
        ),
      ),
    ).resolves.toEqual([]);
  });

  it("keeps user management and other users' credentials away from members", async () => {
    serverFunctionMocks.user.role = 'member';
    await runSql(
      db.batch(
        [
          { id: 'operator-a', email: 'operator@example.com', role: 'member' },
          { id: 'user-b', email: 'b@example.com', role: 'member' },
        ].map((record) => db`INSERT INTO "users" ${db.insert(record)}`),
      ),
    );
    await runSql(
      db`INSERT INTO "user_sessions" ${db.insert({
        id: 'session-b',
        userId: 'user-b',
        sessionId: 'opaque-b',
        lastIp: null,
        createdAt: 100,
        lastSeenAt: 100,
        idleExpiresAt: 9_999_999_999,
        absoluteExpiresAt: 9_999_999_999,
      })}`,
    );
    const adminRequired = 'This action requires an administrator';
    await expect(createUser({ data: { email: 'c@example.com', displayName: '' } })).rejects.toThrow(
      adminRequired,
    );
    await expect(deleteUser({ data: { userId: 'user-b' } })).rejects.toThrow(adminRequired);
    await expect(updateUserRole({ data: { userId: 'user-b', role: 'admin' } })).rejects.toThrow(
      adminRequired,
    );
    await expect(
      updateUserProfile({ data: { userId: 'user-b', email: 'b@example.com', displayName: 'B' } }),
    ).rejects.toThrow(adminRequired);
    await expect(revokeUserSession({ data: { sessionId: 'session-b' } })).rejects.toThrow(
      adminRequired,
    );
    await expect(
      createUserToken({
        data: {
          userId: 'user-b',
          name: 'ci',
          description: '',
          readonly: false,
          packageTarget: '',
          expiresInDays: null,
        },
      }),
    ).rejects.toThrow(adminRequired);
    // Members still manage their own profile name, but not the email that decides sign-in.
    await expect(
      updateUserProfile({
        data: { userId: 'operator-a', email: 'operator@example.com', displayName: 'Me' },
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      updateUserProfile({
        data: { userId: 'operator-a', email: 'other@example.com', displayName: 'Me' },
      }),
    ).rejects.toThrow(adminRequired);
    await expect(
      runSql(
        Sql.readRows(
          schema.userSessions,
          db`SELECT *
FROM "user_sessions"`,
        ),
      ),
    ).resolves.toHaveLength(1);
  });

  it('refuses to demote or delete the last remaining administrator', async () => {
    await runSql(
      db.batch(
        [
          { id: 'operator-a', email: 'operator@example.com', role: 'member' },
          { id: 'user-b', email: 'b@example.com', role: 'admin' },
        ].map((record) => db`INSERT INTO "users" ${db.insert(record)}`),
      ),
    );
    const lastAdmin = 'At least one administrator must remain.';
    await expect(updateUserRole({ data: { userId: 'user-b', role: 'member' } })).rejects.toThrow(
      lastAdmin,
    );
    await expect(deleteUser({ data: { userId: 'user-b' } })).rejects.toThrow(lastAdmin);
    await expect(
      runSql(
        Sql.rows(
          { id: schema.users.fields.id, role: schema.users.fields.role },
          db`SELECT "users"."id", "users"."role"
FROM "users"
WHERE "users"."id" = ${'user-b'}`,
        ),
      ),
    ).resolves.toEqual([{ id: 'user-b', role: 'admin' }]);

    await runSql(db`UPDATE "users" SET "role" = ${'admin'}
WHERE "users"."id" = ${'operator-a'}`);
    await expect(updateUserRole({ data: { userId: 'user-b', role: 'member' } })).resolves.toEqual({
      ok: true,
    });
    await updateUserRole({ data: { userId: 'user-b', role: 'admin' } });
    await expect(deleteUser({ data: { userId: 'user-b' } })).resolves.toEqual({ ok: true });
  });

  it('rejects over-long names, descriptions, and display names with clear messages', async () => {
    await runSql(
      db`INSERT INTO "users" ${db.insert({ id: 'operator-a', email: 'operator@example.com' })}`,
    );

    await expect(
      createUser({ data: { email: 'c@example.com', displayName: 'x'.repeat(121) } }),
    ).rejects.toThrow('Display name must be at most 120 characters.');
    const token = { userId: 'operator-a', readonly: true, packageTarget: '', expiresInDays: null };
    await expect(
      createUserToken({ data: { ...token, name: 'n'.repeat(81), description: '' } }),
    ).rejects.toThrow('Name must be at most 80 characters.');
    await expect(
      createUserToken({ data: { ...token, name: 'ci', description: 'd'.repeat(201) } }),
    ).rejects.toThrow('Description must be at most 200 characters.');
  });

  it('names the conflict when an email is already used, on create and on edit', async () => {
    await seedRegistryUser(db, serverFunctionMocks.user);
    await seedRegistryUser(db, { id: 'user-b', email: 'b@example.com', role: 'member' });
    const taken = 'A user with this email already exists.';
    await expect(
      createUser({ data: { email: 'b@example.com', displayName: '', role: 'member' } }),
    ).rejects.toThrow(taken);
    await expect(
      updateUserProfile({
        data: { userId: 'user-b', email: 'operator@example.com', displayName: '' },
      }),
    ).rejects.toThrow(taken);
    expect(accountState('user-b')).toMatchObject({ email: 'b@example.com', audits: 0 });
  });

  it('keeps sessions and audits nothing when the role stays the same', async () => {
    await seedRegistryUser(db, serverFunctionMocks.user);
    await seedRegistryUser(db, { id: 'user-b', email: 'b@example.com', role: 'member' });
    await seedRows(db, 'user_sessions', [
      {
        id: 'session-b',
        userId: 'user-b',
        sessionId: 'opaque-b',
        idleExpiresAt: 9_999_999_999,
        absoluteExpiresAt: 9_999_999_999,
      },
    ]);

    await updateUserRole({ data: { userId: 'user-b', role: 'member' } });
    expect(accountState('user-b')).toMatchObject({ sessions: 1, audits: 0 });
    await updateUserRole({ data: { userId: 'user-b', role: 'admin' } });
    expect(accountState('user-b')).toMatchObject({ sessions: 0, audits: 1 });
  });

  it("lets administrators change other users' roles but never their own", async () => {
    await runSql(
      db.batch(
        [
          { id: 'operator-a', email: 'operator@example.com', role: 'admin' },
          { id: 'user-b', email: 'b@example.com', role: 'member' },
        ].map((record) => db`INSERT INTO "users" ${db.insert(record)}`),
      ),
    );

    await expect(updateUserRole({ data: { userId: 'user-b', role: 'admin' } })).resolves.toEqual({
      ok: true,
    });
    await expect(
      updateUserRole({ data: { userId: 'operator-a', role: 'member' } }),
    ).rejects.toThrow('You cannot change your own role.');

    const rows = await runSql(
      Sql.rows(
        { id: schema.users.fields.id, role: schema.users.fields.role },
        db`SELECT "users"."id", "users"."role"
FROM "users"`,
      ),
    );
    expect(rows).toEqual(
      expect.arrayContaining([
        { id: 'operator-a', role: 'admin' },
        { id: 'user-b', role: 'admin' },
      ]),
    );
    const audit = await runSql(
      Sql.readRows(
        schema.auditLogs,
        db`SELECT *
FROM "audit_logs"
WHERE "audit_logs"."event_type" = ${'user.role.update'}`,
      ),
    );
    expect(audit).toHaveLength(1);
  });

  it('revokes sessions by database row id', async () => {
    await runSql(
      db.batch(
        [
          { id: 'operator-a', email: 'operator@example.com', role: 'admin' },
          { id: 'user-a', email: 'a@example.com' },
        ].map((record) => db`INSERT INTO "users" ${db.insert(record)}`),
      ),
    );
    await runSql(
      db`INSERT INTO "user_sessions" ${db.insert({
        id: 'session-a',
        userId: 'user-a',
        sessionId: 'opaque-token',
        lastIp: null,
        createdAt: 100,
        lastSeenAt: 100,
        idleExpiresAt: 200,
        absoluteExpiresAt: 300,
      })}`,
    );

    await revokeUserSession({ data: { sessionId: 'session-a' } });

    const row = await runSql(
      Sql.first(
        { id: schema.userSessions.fields.id },
        db`SELECT "user_sessions"."id"
FROM "user_sessions"
WHERE "user_sessions"."id" = ${'session-a'}`,
      ),
    );
    expect(row).toBeUndefined();

    const audit = await runSql(
      Sql.first(
        {
          eventType: schema.auditLogs.fields.eventType,
          actorUserId: schema.auditLogs.fields.actorUserId,
          actorLabel: schema.auditLogs.fields.actorLabel,
          targetType: schema.auditLogs.fields.targetType,
          targetId: schema.auditLogs.fields.targetId,
          payloadJson: schema.auditLogs.fields.payloadJson,
        },
        db`SELECT "audit_logs"."event_type" AS "eventType",
  "audit_logs"."actor_user_id" AS "actorUserId",
  "audit_logs"."actor_label" AS "actorLabel",
  "audit_logs"."target_type" AS "targetType",
  "audit_logs"."target_id" AS "targetId",
  "audit_logs"."payload_json" AS "payloadJson"
FROM "audit_logs"
WHERE "audit_logs"."target_id" = ${'session-a'}`,
      ),
    );
    expect(audit).toEqual({
      eventType: 'user.session.revoke',
      actorUserId: 'operator-a',
      actorLabel: 'operator@example.com',
      targetType: 'session',
      targetId: 'session-a',
      payloadJson: JSON.stringify({ userId: 'user-a' }),
    });
  });

  it('lets members generate only read-only tokens for themselves', async () => {
    serverFunctionMocks.user.role = 'member';
    await runSql(
      db`INSERT INTO "users" ${db.insert({ id: 'operator-a', email: 'operator@example.com', role: 'member' })}`,
    );
    const base = {
      userId: 'operator-a',
      name: 'mine',
      description: '',
      packageTarget: '',
      expiresInDays: null,
    };
    await expect(createUserToken({ data: { ...base, readonly: false } })).rejects.toThrow(
      'This action requires an administrator',
    );
    const token = await createUserToken({ data: { ...base, readonly: true } });
    const row = await runSql(
      Sql.readFirst(
        schema.tokens,
        db`SELECT *
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${token.id}`,
      ),
    );
    expect(row).toMatchObject({ canRead: 1, canPublish: 0, readonly: 1 });
  });

  it('lets members generate publish tokens only for packages their grants cover', async () => {
    serverFunctionMocks.user.role = 'member';
    await runSql(
      db`INSERT INTO "users" ${db.insert({ id: 'operator-a', email: 'operator@example.com', role: 'member' })}`,
    );
    fixture.sqliteDb.exec(`
      INSERT INTO npm_organizations (id, slug, scope, display_name) VALUES ('org-a', 'acme', '@acme', 'Acme');
      INSERT INTO npm_publish_grants (id, user_id, package_name, organization_id)
        VALUES ('g1', 'operator-a', NULL, 'org-a');
    `);
    const base = {
      userId: 'operator-a',
      name: 'mine',
      description: '',
      readonly: false,
      expiresInDays: null,
    };
    const created = await createUserToken({
      data: { ...base, packageTarget: '@acme/new-package' },
    });
    const row = await runSql(
      Sql.readFirst(
        schema.tokens,
        db`SELECT *
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${created.id}`,
      ),
    );
    expect(row).toMatchObject({ canRead: 1, canPublish: 1, readonly: 0 });
    await expect(
      createUserToken({ data: { ...base, packageTarget: '@other/pkg' } }),
    ).rejects.toThrow(
      'You can only create publish tokens for packages you have publish access to.',
    );
    await expect(createUserToken({ data: { ...base, packageTarget: '' } })).rejects.toThrow(
      'This action requires an administrator',
    );
  });

  it('lowercases package targets before checking grants and storing the token scope', async () => {
    serverFunctionMocks.user.role = 'member';
    await runSql(
      db`INSERT INTO "users" ${db.insert({ id: 'operator-a', email: 'operator@example.com', role: 'member' })}`,
    );
    fixture.sqliteDb.exec(`
      INSERT INTO npm_organizations (id, slug, scope, display_name) VALUES ('org-a', 'acme', '@acme', 'Acme');
      INSERT INTO npm_publish_grants (id, user_id, package_name, organization_id)
        VALUES ('g1', 'operator-a', NULL, 'org-a');
    `);
    const base = {
      userId: 'operator-a',
      name: 'mine',
      description: '',
      readonly: false,
      expiresInDays: null,
    };
    const created = await createUserToken({ data: { ...base, packageTarget: '@ACME/Widget' } });
    const scopes = await runSql(
      Sql.readRows(
        schema.tokenScopes,
        db`SELECT *
FROM "npm_token_scopes"
WHERE "npm_token_scopes"."token_id" = ${created.id}`,
      ),
    );
    expect(scopes.map((scope) => scope.target)).toEqual(['@acme/widget', '@acme/widget']);
  });

  it('records a delete audit event for every grant removed with a deleted user', async () => {
    await runSql(
      db.batch(
        [
          { id: 'operator-a', email: 'operator@example.com', role: 'admin' },
          { id: 'user-g', email: 'g@example.com', role: 'member' },
        ].map((record) => db`INSERT INTO "users" ${db.insert(record)}`),
      ),
    );
    fixture.sqliteDb.exec(`
      INSERT INTO npm_organizations (id, slug, scope, display_name) VALUES ('org-a', 'acme', '@acme', 'Acme');
      INSERT INTO npm_publish_grants (id, user_id, package_name, organization_id, role)
        VALUES ('g1', 'user-g', NULL, 'org-a', 'owner');
      INSERT INTO docker_repository_grants (id, user_id, repository_name, namespace, role)
        VALUES ('d1', 'user-g', NULL, 'team', 'maintainer');
    `);

    await deleteUser({ data: { userId: 'user-g' } });

    const events = await runSql(
      Sql.readRows(
        schema.auditLogs,
        db`SELECT *
FROM "audit_logs"
WHERE "audit_logs"."event_type" = ${'npm.publish_grant.delete'}`,
      ),
    );
    expect(events).toHaveLength(1);
    expect(parseJsonObject(events[0]?.payloadJson ?? '{}')).toMatchObject({
      grantId: 'g1',
      memberEmail: 'g@example.com',
      organizationScope: '@acme',
      role: 'owner',
      reason: 'user_deleted',
    });
    expect(
      await runSql(
        Sql.readRows(
          schema.publishGrants,
          db`SELECT *
FROM "npm_publish_grants"`,
        ),
      ),
    ).toEqual([]);

    const dockerEvents = await runSql(
      Sql.readRows(
        schema.auditLogs,
        db`SELECT *
FROM "audit_logs"
WHERE "audit_logs"."event_type" = ${'docker.repository_grant.delete'}`,
      ),
    );
    expect(dockerEvents).toHaveLength(1);
    expect(parseJsonObject(dockerEvents[0]?.payloadJson ?? '{}')).toMatchObject({
      grantId: 'd1',
      namespace: 'team',
      reason: 'user_deleted',
    });
    expect(
      await runSql(
        Sql.readRows(
          schema.dockerRepositoryGrants,
          db`SELECT *
FROM "docker_repository_grants"`,
        ),
      ),
    ).toEqual([]);
  });

  it('writes no grant audit rows when a racing demotion makes the delete refuse', async () => {
    await runSql(
      db.batch(
        [
          { id: 'operator-a', email: 'operator@example.com', role: 'admin' },
          { id: 'user-b', email: 'b@example.com', role: 'admin' },
        ].map((record) => db`INSERT INTO "users" ${db.insert(record)}`),
      ),
    );
    fixture.sqliteDb.exec(`
      INSERT INTO npm_organizations (id, slug, scope, display_name) VALUES ('org-a', 'acme', '@acme', 'Acme');
      INSERT INTO npm_publish_grants (id, user_id, package_name, organization_id, role)
        VALUES ('g1', 'user-b', NULL, 'org-a', 'owner');
      INSERT INTO docker_repository_grants (id, user_id, repository_name, namespace, role)
        VALUES ('d1', 'user-b', NULL, 'team', 'maintainer');
    `);
    // The other administrator is demoted after the pre-checks but before the batch runs.
    const originalBatch = fixture.db.config.db.batch.bind(fixture.db.config.db);
    vi.spyOn(fixture.db.config.db, 'batch').mockImplementation((statements) => {
      fixture.sqliteDb.exec("UPDATE users SET role = 'member' WHERE id = 'operator-a'");
      return originalBatch(statements);
    });

    await expect(deleteUser({ data: { userId: 'user-b' } })).rejects.toThrow(
      'At least one administrator must remain.',
    );

    expect(
      await runSql(
        Sql.rows(
          { id: schema.users.fields.id },
          db`SELECT "users"."id"
FROM "users"`,
        ),
      ),
    ).toHaveLength(2);
    expect(
      await runSql(
        Sql.readRows(
          schema.publishGrants,
          db`SELECT *
FROM "npm_publish_grants"`,
        ),
      ),
    ).toHaveLength(1);
    expect(
      await runSql(
        Sql.readRows(
          schema.dockerRepositoryGrants,
          db`SELECT *
FROM "docker_repository_grants"`,
        ),
      ),
    ).toHaveLength(1);
    expect(
      await runSql(
        Sql.readRows(
          schema.auditLogs,
          db`SELECT *
FROM "audit_logs"`,
        ),
      ),
    ).toEqual([]);
  });

  it('validates the selected user before generating a registry token', async () => {
    await runSql(
      db.batch(
        [
          { id: 'operator-a', email: 'operator@example.com', role: 'admin' },
          { id: 'user-a', email: 'a@example.com' },
        ].map((record) => db`INSERT INTO "users" ${db.insert(record)}`),
      ),
    );

    const token = await createUserToken({
      data: {
        userId: 'user-a',
        name: 'Alice release token',
        description: 'Release automation',
        readonly: false,
        packageTarget: '@scope/pkg',
        expiresInDays: 30,
      },
    });
    expect(token.id).toMatch(/^tok_[A-Za-z0-9]{21}$/);
    expect(token.secret).toMatch(/^npm_[A-Za-z0-9_-]+$/);
    const row = await runSql(
      Sql.first(
        {
          name: schema.tokens.fields.name,
          description: schema.tokens.fields.description,
          ownerUserId: schema.tokens.fields.ownerUserId,
          readonly: schema.tokens.fields.readonly,
          canRead: schema.tokens.fields.canRead,
          canPublish: schema.tokens.fields.canPublish,
        },
        db`SELECT "npm_tokens"."name",
  "npm_tokens"."description",
  "npm_tokens"."owner_user_id" AS "ownerUserId",
  "npm_tokens"."readonly",
  "npm_tokens"."can_read" AS "canRead",
  "npm_tokens"."can_publish" AS "canPublish"
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${token.id}`,
      ),
    );
    expect(row).toEqual({
      name: 'Alice release token',
      description: 'Release automation',
      ownerUserId: 'user-a',
      readonly: 0,
      canRead: 1,
      canPublish: 1,
    });
    const audit = await runSql(
      Sql.first(
        {
          eventType: schema.auditLogs.fields.eventType,
          actorUserId: schema.auditLogs.fields.actorUserId,
          actorLabel: schema.auditLogs.fields.actorLabel,
          targetType: schema.auditLogs.fields.targetType,
          targetId: schema.auditLogs.fields.targetId,
          payloadJson: schema.auditLogs.fields.payloadJson,
        },
        db`SELECT "audit_logs"."event_type" AS "eventType",
  "audit_logs"."actor_user_id" AS "actorUserId",
  "audit_logs"."actor_label" AS "actorLabel",
  "audit_logs"."target_type" AS "targetType",
  "audit_logs"."target_id" AS "targetId",
  "audit_logs"."payload_json" AS "payloadJson"
FROM "audit_logs"
WHERE "audit_logs"."target_id" = ${token.id}`,
      ),
    );
    expect(audit).toMatchObject({
      eventType: 'npm.token.create',
      actorUserId: 'operator-a',
      actorLabel: 'operator@example.com',
      targetType: 'token',
      targetId: token.id,
    });
    const payload = parseJsonObject(audit?.payloadJson ?? '{}');
    expect(payload).toMatchObject({
      ownerUserId: 'user-a',
      name: 'Alice release token',
      readonly: false,
      packageTarget: '@scope/pkg',
    });
    expect(payload.secret).toBeUndefined();
    expect(audit?.payloadJson).not.toContain(token.secret);

    await expect(
      createUserToken({
        data: {
          userId: 'missing-user',
          name: 'Missing user token',
          description: '',
          readonly: true,
          packageTarget: '',
          expiresInDays: null,
        },
      }),
    ).rejects.toThrow('User was not found');
  });

  it('revokes only tokens owned by the selected user', async () => {
    await runSql(
      db.batch(
        [
          { id: 'operator-a', email: 'operator@example.com', role: 'admin' },
          { id: 'user-a', email: 'a@example.com' },
          { id: 'user-b', email: 'b@example.com' },
        ].map((record) => db`INSERT INTO "users" ${db.insert(record)}`),
      ),
    );
    await runSql(
      db.batch(
        [
          {
            id: 'token-a',
            name: 'Owned token',
            tokenPrefix: 'prefix-token-a',
            tokenHash: 'hash-token-a',
            tokenMask: 'npm_tok...ken-a',
            ownerUserId: 'user-a',
          },
          {
            id: 'token-b',
            name: 'Other token',
            tokenPrefix: 'prefix-token-b',
            tokenHash: 'hash-token-b',
            tokenMask: 'npm_tok...ken-b',
            ownerUserId: 'user-b',
          },
        ].map((record) => db`INSERT INTO "npm_tokens" ${db.insert(record)}`),
      ),
    );

    await revokeUserToken({
      data: {
        userId: 'user-a',
        tokenId: 'token-a',
      },
    });

    const tokenA = await runSql(
      Sql.first(
        { revokedAt: schema.tokens.fields.revokedAt },
        db`SELECT "npm_tokens"."revoked_at" AS "revokedAt"
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${'token-a'}`,
      ),
    );
    const tokenB = await runSql(
      Sql.first(
        { revokedAt: schema.tokens.fields.revokedAt },
        db`SELECT "npm_tokens"."revoked_at" AS "revokedAt"
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${'token-b'}`,
      ),
    );
    expect(tokenA?.revokedAt).toEqual(expect.any(Number));
    expect(tokenB?.revokedAt).toBeNull();
    const audit = await runSql(
      Sql.first(
        {
          eventType: schema.auditLogs.fields.eventType,
          actorUserId: schema.auditLogs.fields.actorUserId,
          actorLabel: schema.auditLogs.fields.actorLabel,
          targetType: schema.auditLogs.fields.targetType,
          targetId: schema.auditLogs.fields.targetId,
          payloadJson: schema.auditLogs.fields.payloadJson,
        },
        db`SELECT "audit_logs"."event_type" AS "eventType",
  "audit_logs"."actor_user_id" AS "actorUserId",
  "audit_logs"."actor_label" AS "actorLabel",
  "audit_logs"."target_type" AS "targetType",
  "audit_logs"."target_id" AS "targetId",
  "audit_logs"."payload_json" AS "payloadJson"
FROM "audit_logs"
WHERE "audit_logs"."target_id" = ${'token-a'}`,
      ),
    );
    expect(audit).toEqual({
      eventType: 'npm.token.revoke',
      actorUserId: 'operator-a',
      actorLabel: 'operator@example.com',
      targetType: 'token',
      targetId: 'token-a',
      payloadJson: JSON.stringify({ ownerUserId: 'user-a' }),
    });

    await expect(
      revokeUserToken({
        data: {
          userId: 'user-a',
          tokenId: 'token-b',
        },
      }),
    ).rejects.toThrow('User-owned registry token was not found');
  });

  it('revokes sessions and unlinks identities when an admin changes a user email, while non-admin profile edits leave email untouched', async () => {
    await seedRegistryUser(db, { id: 'operator-a', email: 'operator@example.com', role: 'admin' });
    await seedRegistryUser(db, { id: 'member-a', email: 'old@example.com', role: 'member' });
    await runSql(
      db`INSERT INTO "user_identities" ${db.insert({
        id: 'idn-member-a',
        userId: 'member-a',
        provider: 'okta',
        providerSubject: 'okta-member-a',
        email: 'old@example.com',
        emailVerified: 1,
        providerClaims: '{}',
        createdAt: 100,
        updatedAt: 100,
      })}`,
    );
    await runSql(
      db`INSERT INTO "user_sessions" ${db.insert({
        id: 'ses-member-a',
        userId: 'member-a',
        sessionId: 'hash-member-a',
        createdAt: 100,
        lastSeenAt: 100,
        idleExpiresAt: 5000,
        absoluteExpiresAt: 5000,
        loginProvider: 'okta',
        providerSubject: 'okta-member-a',
      })}`,
    );

    await updateUserProfile({
      data: { userId: 'member-a', email: 'new@example.com', displayName: 'New Owner' },
    });

    const sessions = await runSql(
      Sql.readRows(
        schema.userSessions,
        db`SELECT * FROM "user_sessions" WHERE "user_sessions"."user_id" = ${'member-a'}`,
      ),
    );
    const identities = await runSql(
      Sql.readRows(
        schema.userIdentities,
        db`SELECT * FROM "user_identities" WHERE "user_identities"."user_id" = ${'member-a'}`,
      ),
    );
    expect(sessions).toEqual([]);
    expect(identities).toEqual([]);
  });

  it('keeps the only administrator signed in when they change their own email, until another one exists', async () => {
    const operator = { userId: 'operator-a', email: 'operator@example.com' };
    await seedRegistryUser(db, { id: 'operator-a', email: operator.email, role: 'admin' });
    await seedRegistryUser(db, { id: 'member-a', email: 'member@example.com', role: 'member' });
    await runSql(
      db`INSERT INTO "user_identities" ${db.insert({
        id: 'idn-operator',
        userId: 'operator-a',
        provider: 'okta',
        providerSubject: 'okta-operator',
        email: operator.email,
      })}`,
    );
    await runSql(
      db`INSERT INTO "user_sessions" ${db.insert({
        id: 'ses-operator',
        userId: 'operator-a',
        sessionId: 'hash-operator',
        createdAt: 100,
        lastSeenAt: 100,
        idleExpiresAt: 5000,
        absoluteExpiresAt: 5000,
      })}`,
    );
    const change = { data: { ...operator, email: 'typo@example.com', displayName: 'Operator' } };
    await expect(updateUserProfile(change)).rejects.toThrow('Promote another administrator first');
    expect(accountState('operator-a')).toEqual({
      email: operator.email,
      sessions: 1,
      identities: 1,
      audits: 0,
    });

    // The display name alone revokes nothing and stays editable.
    await updateUserProfile({ data: { ...operator, displayName: 'Operator' } });
    expect(accountState('operator-a')).toEqual({
      email: operator.email,
      sessions: 1,
      identities: 1,
      audits: 1,
    });

    await runSql(db`UPDATE "users" SET "role" = ${'admin'}
WHERE "users"."id" = ${'member-a'}`);
    await expect(updateUserProfile(change)).resolves.toEqual({ ok: true });
    expect(accountState('operator-a')).toEqual({
      email: 'typo@example.com',
      sessions: 0,
      identities: 0,
      audits: 2,
    });
  });

  it('keeps the new sign-in of a sole administrator when a duplicate email change arrives late', async () => {
    await seedRegistryUser(db, { id: 'operator-a', email: 'operator@example.com', role: 'admin' });
    await seedRegistryUser(db, { id: 'admin-b', email: 'old@example.com', role: 'admin' });
    const change = { data: { userId: 'admin-b', email: 'new@example.com', displayName: 'Admin' } };
    const originalBatch = db.batch.bind(db);
    // The duplicate has read the old email. Before it writes, the first save commits, the user signs
    // in with the new email and the other administrator is demoted.
    vi.spyOn(db, 'batch').mockImplementationOnce((statements) =>
      Effect.andThen(
        Effect.promise(async () => {
          await updateUserProfile(change);
          await runSql(
            db`INSERT INTO "user_identities" ${db.insert({
              id: 'idn-new',
              userId: 'admin-b',
              provider: 'okta',
              providerSubject: 'okta-new',
              email: 'new@example.com',
            })}`,
          );
          await runSql(
            db`INSERT INTO "user_sessions" ${db.insert({
              id: 'ses-new',
              userId: 'admin-b',
              sessionId: 'hash-new',
              createdAt: 100,
              lastSeenAt: 100,
              idleExpiresAt: 5000,
              absoluteExpiresAt: 5000,
            })}`,
          );
          await runSql(db`UPDATE "users" SET "role" = ${'member'}
WHERE "users"."id" = ${'operator-a'}`);
        }),
        originalBatch(statements),
      ),
    );

    await expect(updateUserProfile(change)).rejects.toThrow('Promote another administrator first');
    expect(accountState('admin-b')).toEqual({
      email: 'new@example.com',
      sessions: 1,
      identities: 1,
      audits: 1,
    });
  });

  it('revokes browser sessions on promotion and revokes both sessions and admin npm tokens on demotion', async () => {
    await seedRegistryUser(db, { id: 'operator-a', email: 'operator@example.com', role: 'admin' });
    await seedRegistryUser(db, { id: 'member-a', email: 'member@example.com', role: 'member' });
    await runSql(
      db`INSERT INTO "user_sessions" ${db.insert({
        id: 'ses-member-1',
        userId: 'member-a',
        sessionId: 'hash-member-1',
        createdAt: 100,
        lastSeenAt: 100,
        idleExpiresAt: 5000,
        absoluteExpiresAt: 5000,
      })}`,
    );

    await updateUserRole({ data: { userId: 'member-a', role: 'admin' } });
    expect(
      await runSql(
        Sql.readRows(
          schema.userSessions,
          db`SELECT * FROM "user_sessions" WHERE "user_sessions"."user_id" = ${'member-a'}`,
        ),
      ),
    ).toEqual([]);

    await runSql(
      db.batch([
        db`INSERT INTO "user_sessions" ${db.insert({
          id: 'ses-admin-2',
          userId: 'member-a',
          sessionId: 'hash-admin-2',
          createdAt: 200,
          lastSeenAt: 200,
          idleExpiresAt: 5000,
          absoluteExpiresAt: 5000,
        })}`,
        db`INSERT INTO "npm_tokens" ${db.insert({
          id: 'tok-admin',
          name: 'Admin token',
          tokenPrefix: 'pref-admin',
          tokenHash: 'hash-admin',
          tokenMask: 'npm_adm...min',
          ownerUserId: 'member-a',
          kind: 'admin',
          readonly: 0,
          canRead: 1,
          canPublish: 1,
          createdAt: 200,
          updatedAt: 200,
        })}`,
        db`INSERT INTO "npm_tokens" ${db.insert({
          id: 'tok-auto',
          name: 'Auto token',
          tokenPrefix: 'pref-auto',
          tokenHash: 'hash-auto',
          tokenMask: 'npm_aut...uto',
          ownerUserId: 'member-a',
          kind: 'automation',
          readonly: 1,
          canRead: 1,
          canPublish: 0,
          createdAt: 200,
          updatedAt: 200,
        })}`,
      ]),
    );

    await updateUserRole({ data: { userId: 'member-a', role: 'member' } });

    expect(
      await runSql(
        Sql.readRows(
          schema.userSessions,
          db`SELECT * FROM "user_sessions" WHERE "user_sessions"."user_id" = ${'member-a'}`,
        ),
      ),
    ).toEqual([]);
    const adminToken = await runSql(
      Sql.first(
        { revokedAt: schema.tokens.fields.revokedAt },
        db`SELECT "npm_tokens"."revoked_at" AS "revokedAt" FROM "npm_tokens" WHERE "npm_tokens"."id" = ${'tok-admin'}`,
      ),
    );
    const autoToken = await runSql(
      Sql.first(
        { revokedAt: schema.tokens.fields.revokedAt },
        db`SELECT "npm_tokens"."revoked_at" AS "revokedAt" FROM "npm_tokens" WHERE "npm_tokens"."id" = ${'tok-auto'}`,
      ),
    );
    expect(adminToken?.revokedAt).not.toBeNull();
    expect(autoToken?.revokedAt).toBeNull();
  });

  it('does not overwrite revoked_at or emit duplicate audit events when re-revoking a user token', async () => {
    await seedRegistryUser(db, { id: 'operator-a', email: 'operator@example.com', role: 'admin' });
    await seedRegistryUser(db, { id: 'user-a', email: 'a@example.com', role: 'member' });
    await runSql(
      db`INSERT INTO "npm_tokens" ${db.insert({
        id: 'token-revoked',
        name: 'Already revoked',
        tokenPrefix: 'pref-rev',
        tokenHash: 'hash-rev',
        tokenMask: 'npm_rev...rev',
        ownerUserId: 'user-a',
        kind: 'automation',
        revokedAt: 500,
        createdAt: 100,
        updatedAt: 500,
      })}`,
    );

    await revokeUserToken({ data: { userId: 'user-a', tokenId: 'token-revoked' } });

    const row = await runSql(
      Sql.first(
        { revokedAt: schema.tokens.fields.revokedAt },
        db`SELECT "npm_tokens"."revoked_at" AS "revokedAt" FROM "npm_tokens" WHERE "npm_tokens"."id" = ${'token-revoked'}`,
      ),
    );
    expect(row?.revokedAt).toBe(500);
    const events = await runSql(
      Sql.readRows(
        schema.auditLogs,
        db`SELECT * FROM "audit_logs" WHERE "audit_logs"."target_id" = ${'token-revoked'}`,
      ),
    );
    expect(events).toEqual([]);
  });

  it('scopes user detail queries to the requested user so another user cannot evict their tokens or sessions', async () => {
    await seedRegistryUser(db, { id: 'operator-a', email: 'operator@example.com', role: 'admin' });
    await seedRegistryUser(db, { id: 'victim', email: 'victim@example.com', role: 'member' });
    await seedRegistryUser(db, { id: 'flooder', email: 'flooder@example.com', role: 'member' });
    await runSql(
      db.batch([
        db`INSERT INTO "user_sessions" ${db.insert({
          id: 'ses-victim',
          userId: 'victim',
          sessionId: 'hash-victim',
          createdAt: 10,
          lastSeenAt: 10,
          idleExpiresAt: 9_999_999_999,
          absoluteExpiresAt: 9_999_999_999,
        })}`,
        db`INSERT INTO "npm_tokens" ${db.insert({
          id: 'tok-victim',
          name: 'Victim token',
          tokenPrefix: 'pref-vic',
          tokenHash: 'hash-vic',
          tokenMask: 'npm_vic...vic',
          ownerUserId: 'victim',
          kind: 'automation',
          createdAt: 10,
          updatedAt: 10,
        })}`,
      ]),
    );
    // Insert 505 newer sessions and tokens for another user.
    const floodSessions = Array.from({ length: 505 }, (_, i) => ({
      id: `ses-flood-${i}`,
      userId: 'flooder',
      sessionId: `hash-flood-${i}`,
      createdAt: 1000 + i,
      lastSeenAt: 1000 + i,
      idleExpiresAt: 9_999_999_999,
      absoluteExpiresAt: 9_999_999_999,
    }));
    const floodTokens = Array.from({ length: 505 }, (_, i) => ({
      id: `tok-flood-${i}`,
      name: `Flood ${i}`,
      tokenPrefix: `pref-fl-${i}`,
      tokenHash: `hash-fl-${i}`,
      tokenMask: 'npm_fl...fl',
      ownerUserId: 'flooder',
      kind: 'automation' as const,
      createdAt: 1000 + i,
      updatedAt: 1000 + i,
    }));
    await runSql(
      db.batch([
        ...Sql.chunk(floodSessions, 10).map(
          (chunk) => db`INSERT INTO "user_sessions" ${db.insert(Sql.nonEmpty(chunk))}`,
        ),
        ...Sql.chunk(floodTokens, 5).map(
          (chunk) => db`INSERT INTO "npm_tokens" ${db.insert(Sql.nonEmpty(chunk))}`,
        ),
      ]),
    );

    const detail = await run(getUserDetailHandler('victim'));
    expect(detail?.sessions.map((session) => session.id)).toEqual(['ses-victim']);
    expect(detail?.tokens.map((token) => token.id)).toEqual(['tok-victim']);
  });
});

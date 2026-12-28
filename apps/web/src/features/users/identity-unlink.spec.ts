import type { RegistryManagementFixture } from '@/test/test-utils.ts';

import { runTest } from '@/test/runtime.ts';
import { createRegistryManagementFixture, seedRegistryUser } from '@/test/test-utils.ts';
import * as schema from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { Schema } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { unlinkUserIdentityHandler } from './operations.server.ts';

const parseJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

describe('unlinkUserIdentity', () => {
  let fixture: RegistryManagementFixture;
  let role: 'admin' | 'member';

  const unlinkUserIdentity = (input: { data: unknown }) =>
    runTest(unlinkUserIdentityHandler(input.data), {
      db: fixture.db,
      user: {
        id: 'operator-a',
        email: 'operator@example.com',
        displayName: null,
        role,
      },
    });

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    role = 'admin';
    await seedRegistryUser(fixture.db, {
      id: 'operator-a',
      email: 'operator@example.com',
      role: 'admin',
    });
    await seedRegistryUser(fixture.db, {
      id: 'member-a',
      email: 'alice@example.com',
      role: 'member',
    });
    await runSql(
      fixture.db.batch(
        [
          {
            id: 'idn-okta',
            userId: 'member-a',
            provider: 'okta',
            providerSubject: 'okta-sub',
            email: 'alice@example.com',
            emailVerified: 1,
            providerClaims: '{"sub":"okta-sub","email":"alice@example.com"}',
            createdAt: 100,
            updatedAt: 100,
          },
          {
            id: 'idn-google',
            userId: 'member-a',
            provider: 'google',
            providerSubject: 'google-sub',
            email: 'alice@example.com',
            emailVerified: 1,
            providerClaims: '{}',
            createdAt: 100,
            updatedAt: 100,
          },
        ].map((record) => fixture.db`INSERT INTO "user_identities" ${fixture.db.insert(record)}`),
      ),
    );
  });

  afterEach(() => {
    fixture.close();
  });

  it('deletes only the selected identity and audits it without claims', async () => {
    await expect(unlinkUserIdentity({ data: { identityId: 'idn-okta' } })).resolves.toEqual({
      ok: true,
    });

    const remaining = await runSql(
      Sql.readRows(
        schema.userIdentities,
        fixture.db`SELECT *
FROM "user_identities"`,
      ),
    );
    expect(remaining.map((row) => row.id)).toEqual(['idn-google']);
    const [event] = await runSql(
      Sql.readRows(
        schema.auditLogs,
        fixture.db`SELECT *
FROM "audit_logs"
WHERE "audit_logs"."event_type" = ${'user.identity.unlink'}`,
      ),
    );
    expect(event).toMatchObject({
      actorUserId: 'operator-a',
      targetType: 'user',
      targetId: 'member-a',
    });
    expect(parseJson(event?.payloadJson ?? '{}')).toEqual({
      identityId: 'idn-okta',
      provider: 'okta',
      user: 'member-a',
    });
    expect(event?.payloadJson).not.toContain('okta-sub');
    expect(event?.payloadJson).not.toContain('alice@example.com');
  });

  it('is restricted to administrators', async () => {
    role = 'member';

    await expect(unlinkUserIdentity({ data: { identityId: 'idn-okta' } })).rejects.toThrow(
      'This action requires an administrator',
    );
    expect(
      await runSql(
        Sql.readRows(
          schema.userIdentities,
          fixture.db`SELECT *
FROM "user_identities"`,
        ),
      ),
    ).toHaveLength(2);
  });

  it('reports an unknown identity without writing an audit event', async () => {
    await expect(unlinkUserIdentity({ data: { identityId: 'idn-missing' } })).rejects.toThrow(
      'not found',
    );
    expect(
      await runSql(
        Sql.readRows(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"`,
        ),
      ),
    ).toHaveLength(0);
  });

  it('revokes active browser sessions authenticated through the unlinked identity in the same batch', async () => {
    await runSql(
      fixture.db.batch(
        [
          {
            id: 'ses-okta',
            userId: 'member-a',
            sessionId: 'hash-okta',
            createdAt: 100,
            lastSeenAt: 100,
            idleExpiresAt: 5000,
            absoluteExpiresAt: 5000,
            loginProvider: 'okta' as const,
            providerSubject: 'okta-sub',
          },
          {
            id: 'ses-google',
            userId: 'member-a',
            sessionId: 'hash-google',
            createdAt: 100,
            lastSeenAt: 100,
            idleExpiresAt: 5000,
            absoluteExpiresAt: 5000,
            loginProvider: 'google' as const,
            providerSubject: 'google-sub',
          },
          {
            id: 'ses-other-user',
            userId: 'operator-a',
            sessionId: 'hash-other',
            createdAt: 100,
            lastSeenAt: 100,
            idleExpiresAt: 5000,
            absoluteExpiresAt: 5000,
            loginProvider: 'okta' as const,
            providerSubject: 'okta-sub',
          },
        ].map((record) => fixture.db`INSERT INTO "user_sessions" ${fixture.db.insert(record)}`),
      ),
    );

    await expect(unlinkUserIdentity({ data: { identityId: 'idn-okta' } })).resolves.toEqual({
      ok: true,
    });

    const remainingSessions = await runSql(
      Sql.readRows(
        schema.userSessions,
        fixture.db`SELECT *
FROM "user_sessions"
ORDER BY "user_sessions"."id" ASC`,
      ),
    );
    expect(remainingSessions.map((row) => row.id)).toEqual(['ses-google', 'ses-other-user']);
  });
});

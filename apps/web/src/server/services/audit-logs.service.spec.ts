import type { DatabaseClient } from '@tarlane/db/d1';

import { runWithClient } from '@/test/runtime.ts';
import * as schema from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import type { RegistryManagementFixture } from '../../test/test-utils.ts';
import type { AuthAuditInput } from './audit-logs.service.ts';

import { createRegistryManagementFixture } from '../../test/test-utils.ts';
import {
  AuditLogs,
  buildProviderLogoutAuditStatement,
  insertAuditRowUnlessUserExists,
} from './audit-logs.service.ts';

/**
 * Writes a sanitized auth audit-log event over an Effect SQL client.
 */
function writeAuthAuditLog(db: DatabaseClient, input: AuthAuditInput) {
  return runWithClient(
    db,
    AuditLogs.use((logs) => logs.writeAuth(input)),
    AuditLogs.layer,
  );
}

describe('writeAuthAuditLog', () => {
  let fixture: RegistryManagementFixture;

  beforeEach(() => {
    fixture = createRegistryManagementFixture();
  });

  afterEach(() => {
    fixture.close();
  });

  it('writes auth audit logs without artifact fields or undefined payload values', async () => {
    const eventId = await writeAuthAuditLog(fixture.db, {
      eventType: 'auth.login.failure',
      actorUserId: null,
      targetUserId: 'user-1',
      actorLabel: 'user@example.com',
      provider: 'google',
      reason: 'oauth_state_missing',
      identityId: 'identity-1',
      ipAddress: '203.0.113.10',
      userAgent: 'vitest',
      now: 123,
    });
    expect(eventId).toMatch(/^evt_[A-Za-z0-9]{21}$/);
    const row = await runSql(
      Sql.first(
        {
          eventType: schema.auditLogs.fields.eventType,
          actorType: schema.auditLogs.fields.actorType,
          actorUserId: schema.auditLogs.fields.actorUserId,
          actorLabel: schema.auditLogs.fields.actorLabel,
          targetType: schema.auditLogs.fields.targetType,
          targetId: schema.auditLogs.fields.targetId,
          artifactKind: schema.auditLogs.fields.artifactKind,
          artifactName: schema.auditLogs.fields.artifactName,
          artifactReference: schema.auditLogs.fields.artifactReference,
          ipAddress: schema.auditLogs.fields.ipAddress,
          userAgent: schema.auditLogs.fields.userAgent,
          payloadJson: schema.auditLogs.fields.payloadJson,
          createdAt: schema.auditLogs.fields.createdAt,
        },
        fixture.db`SELECT "audit_logs"."event_type" AS "eventType",
  "audit_logs"."actor_type" AS "actorType",
  "audit_logs"."actor_user_id" AS "actorUserId",
  "audit_logs"."actor_label" AS "actorLabel",
  "audit_logs"."target_type" AS "targetType",
  "audit_logs"."target_id" AS "targetId",
  "audit_logs"."artifact_kind" AS "artifactKind",
  "audit_logs"."artifact_name" AS "artifactName",
  "audit_logs"."artifact_reference" AS "artifactReference",
  "audit_logs"."ip_address" AS "ipAddress",
  "audit_logs"."user_agent" AS "userAgent",
  "audit_logs"."payload_json" AS "payloadJson",
  "audit_logs"."created_at" AS "createdAt"
FROM "audit_logs"
WHERE "audit_logs"."id" = ${eventId}`,
      ),
    );
    expect(row).toEqual({
      eventType: 'auth.login.failure',
      actorType: 'anonymous',
      actorUserId: null,
      actorLabel: 'user@example.com',
      targetType: 'user',
      targetId: 'user-1',
      artifactKind: null,
      artifactName: null,
      artifactReference: null,
      ipAddress: '203.0.113.10',
      userAgent: 'vitest',
      payloadJson: JSON.stringify({
        provider: 'google',
        reason: 'oauth_state_missing',
        identityId: 'identity-1',
      }),
      createdAt: 123,
    });
    expect(row?.payloadJson).not.toContain('undefined');
    expect(row?.payloadJson).not.toContain('secret');
  });
});

describe('conditional audit rows in a D1 batch', () => {
  let fixture: RegistryManagementFixture;

  beforeEach(() => {
    fixture = createRegistryManagementFixture();
    fixture.sqliteDb.exec(
      "INSERT INTO users (id, email, role) VALUES ('u1', 'u1@example.com', 'member')",
    );
  });

  afterEach(() => {
    fixture.close();
  });

  /**
   * Reads the stored audit rows.
   */
  function auditRows() {
    return fixture.sqliteDb
      .prepare('SELECT id, actor_type, payload_json, created_at > 0 AS stamped FROM audit_logs')
      .all();
  }

  it('writes a row that waits for a user delete only once the delete removed the user', async () => {
    const db = fixture.db;
    const row = { id: 'evt_1', eventType: 'user.deleted', actorLabel: 'admin@example.com' };
    await runSql(Sql.batch(db, [insertAuditRowUnlessUserExists(db, row, 'u1')]));
    expect(auditRows()).toEqual([]);

    await runSql(
      Sql.batch(db, [
        db`DELETE FROM "users"
WHERE "users"."id" = ${'u1'}`,
        insertAuditRowUnlessUserExists(db, row, 'u1'),
      ]),
    );
    // Columns the row leaves out take their defaults.
    expect(auditRows()).toEqual([
      { id: 'evt_1', actor_type: 'system', payload_json: '{}', stamped: 1 },
    ]);
  });

  it('writes a provider logout row only while its condition holds', async () => {
    const db = fixture.db;
    const input = {
      eventType: 'auth.logout.universal',
      provider: 'okta',
      targetUserId: 'u1',
      payload: { sessionsRevoked: 1 },
      now: 100,
    } as const;
    await runSql(
      Sql.batch(db, [
        buildProviderLogoutAuditStatement(db, { ...input, id: 'evt_skip' }, sql`1 = 0`),
      ]),
    );
    await runSql(
      Sql.batch(db, [
        buildProviderLogoutAuditStatement(db, { ...input, id: 'evt_kept' }, sql`1 = 1`),
      ]),
    );

    expect(auditRows()).toEqual([
      {
        id: 'evt_kept',
        actor_type: 'system',
        payload_json: '{"provider":"okta","sessionsRevoked":1}',
        stamped: 1,
      },
    ]);
  });
});

import { beforeAll, describe, expect, it } from 'vite-plus/test';

import * as Sql from '../../sql.ts';
import { runSql } from '../../test/client.ts';
import { applySchemaMigrations, db, seedToken, uniqueName } from '../../test/test-utils.ts';
import { auditLogs } from './index.ts';

describe('audit logs schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the audit_logs table', () => {
    expect(auditLogs.tableName).toBe('audit_logs');
  });

  it('stores generic artifact audit events with defaults', async () => {
    const id = uniqueName('audit-log');
    await runSql(
      db()`INSERT INTO "audit_logs" ${db().insert({
        id,
        eventType: 'npm.package.publish',
        targetType: 'artifact',
        artifactKind: 'npm_package',
        artifactName: '@scope/pkg',
        artifactReference: '1.0.0',
        ipAddress: '203.0.113.10',
      })}`,
    );

    const row = await runSql(
      Sql.first(
        {
          payloadJson: auditLogs.fields.payloadJson,
          createdAt: auditLogs.fields.createdAt,
          actorType: auditLogs.fields.actorType,
          artifactName: auditLogs.fields.artifactName,
          artifactReference: auditLogs.fields.artifactReference,
          ipAddress: auditLogs.fields.ipAddress,
        },
        db()`SELECT "audit_logs"."payload_json" AS "payloadJson",
  "audit_logs"."created_at" AS "createdAt",
  "audit_logs"."actor_type" AS "actorType",
  "audit_logs"."artifact_name" AS "artifactName",
  "audit_logs"."artifact_reference" AS "artifactReference",
  "audit_logs"."ip_address" AS "ipAddress"
FROM "audit_logs"
WHERE "audit_logs"."id" = ${id}`,
      ),
    );
    expect(row).toMatchObject({
      payloadJson: '{}',
      createdAt: expect.any(Number),
      actorType: 'system',
      artifactName: '@scope/pkg',
      artifactReference: '1.0.0',
      ipAddress: '203.0.113.10',
    });
  });

  it('stores auth audit events without artifact fields', async () => {
    const id = uniqueName('auth-audit-log');
    await runSql(
      db()`INSERT INTO "audit_logs" ${db().insert({
        id,
        eventType: 'auth.login.failure',
        actorType: 'anonymous',
        targetType: 'user',
        actorLabel: 'unknown@example.com',
        payloadJson: JSON.stringify({ provider: 'google', reason: 'unknown_user' }),
      })}`,
    );

    const row = await runSql(
      Sql.first(
        {
          eventType: auditLogs.fields.eventType,
          actorType: auditLogs.fields.actorType,
          targetType: auditLogs.fields.targetType,
          actorLabel: auditLogs.fields.actorLabel,
          artifactKind: auditLogs.fields.artifactKind,
          payloadJson: auditLogs.fields.payloadJson,
        },
        db()`SELECT "audit_logs"."event_type" AS "eventType",
  "audit_logs"."actor_type" AS "actorType",
  "audit_logs"."target_type" AS "targetType",
  "audit_logs"."actor_label" AS "actorLabel",
  "audit_logs"."artifact_kind" AS "artifactKind",
  "audit_logs"."payload_json" AS "payloadJson"
FROM "audit_logs"
WHERE "audit_logs"."id" = ${id}`,
      ),
    );
    expect(row).toEqual({
      eventType: 'auth.login.failure',
      actorType: 'anonymous',
      targetType: 'user',
      actorLabel: 'unknown@example.com',
      artifactKind: null,
      payloadJson: JSON.stringify({ provider: 'google', reason: 'unknown_user' }),
    });
  });

  it('rejects invalid JSON payloads and strict type mismatches', async () => {
    const base = uniqueName('bad-audit-log');
    await expect(
      runSql(
        db()`INSERT INTO "audit_logs" ${db().insert({
          id: `${base}-payload`,
          eventType: 'audit.bad',
          actorType: 'system',
          payloadJson: 'not-json',
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(db()`INSERT INTO "audit_logs" ("id", "event_type", "actor_type", "created_at")
VALUES (${`${base}-created`}, ${'audit.bad'}, ${'system'}, ${'not-an-integer'})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(db()`INSERT INTO "audit_logs" ("id", "event_type", "actor_type")
VALUES (${`${base}-actor-type`}, ${'audit.bad'}, ${'robot'})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('sets token references to null when the token is deleted', async () => {
    const token = await seedToken();
    const id = uniqueName('audit-log-token');
    await runSql(
      db()`INSERT INTO "audit_logs" ${db().insert({
        id,
        eventType: 'npm.token.used',
        actorType: 'token',
        actorTokenId: token.id,
      })}`,
    );
    await runSql(db()`DELETE FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${token.id}`);

    const row = await runSql(
      Sql.first(
        { actorTokenId: auditLogs.fields.actorTokenId },
        db()`SELECT "audit_logs"."actor_token_id" AS "actorTokenId"
FROM "audit_logs"
WHERE "audit_logs"."id" = ${id}`,
      ),
    );
    expect(row?.actorTokenId).toBeNull();
  });

  it('requires a real token when actor_token_id is provided', async () => {
    await expect(
      runSql(
        db()`INSERT INTO "audit_logs" ${db().insert({
          id: uniqueName('audit-log-missing-token'),
          eventType: 'npm.token.used',
          actorType: 'token',
          actorTokenId: 'missing-token',
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });
});

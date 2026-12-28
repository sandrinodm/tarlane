import type { RegistryManagementFixture } from '@/test/test-utils.ts';

import { runTest, testAdmin } from '@/test/runtime.ts';
import {
  createRegistryManagementFixture,
  seedPackageVersion,
  seedRegistryPackage,
  seedRegistryUser,
  seedRows,
} from '@/test/test-utils.ts';
import * as schema from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { Schema } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { cleanupPublishAttemptsHandler } from './operations.server.ts';

const parseJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

describe('publish attempt functions', () => {
  let fixture: RegistryManagementFixture;
  let deleteObject: ReturnType<typeof vi.fn<(key: string | Array<string>) => Promise<void>>>;
  let bucket: Partial<R2Bucket>;
  const cleanupPublishAttempts = (
    input: { data: unknown },
    user: typeof testAdmin | null = testAdmin,
  ) => runTest(cleanupPublishAttemptsHandler(input.data), { db: fixture.db, user, bucket });

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-06T00:00:00Z'));
    fixture = createRegistryManagementFixture();
    deleteObject = vi.fn<(key: string | Array<string>) => Promise<void>>(async () => undefined);
    bucket = { delete: deleteObject };
    await seedRegistryUser(fixture.db, testAdmin);
    await seedRegistryPackage(fixture.db);
  });

  afterEach(() => {
    fixture.close();
    vi.useRealTimers();
  });

  it('returns stale publish attempt counts without mutating rows during dry runs', async () => {
    await seedPublishAttempt('attempt-a', 'started', 'packages/widget-1.0.0.tgz');

    const result = await cleanupPublishAttempts({
      data: {
        olderThanSeconds: 60,
        limit: 50,
        dryRun: true,
      },
    });

    const attempt = await runSql(
      Sql.readFirst(
        schema.publishAttempts,
        fixture.db`SELECT *
FROM "npm_publish_attempts" LIMIT ${1}`,
      ),
    );
    const audits = await runSql(
      Sql.readRows(
        schema.auditLogs,
        fixture.db`SELECT *
FROM "audit_logs"`,
      ),
    );

    expect(result).toEqual({
      dryRun: true,
      olderThanSeconds: 60,
      limit: 50,
      scanned: 1,
      attemptsUpdated: 0,
      r2Deleted: 0,
      r2Skipped: 0,
    });
    expect(bucket.delete).not.toHaveBeenCalled();
    expect(attempt?.status).toBe('started');
    expect(audits).toEqual([]);
  });

  it('fails stale publish attempts, deletes uploaded objects, and audits cleanup work', async () => {
    await seedPublishAttempt('attempt-a', 'r2_uploaded', 'packages/widget-1.0.0.tgz');

    const result = await cleanupPublishAttempts({
      data: {
        olderThanSeconds: 60,
        limit: 50,
        dryRun: false,
      },
    });

    const attempt = await runSql(
      Sql.readFirst(
        schema.publishAttempts,
        fixture.db`SELECT *
FROM "npm_publish_attempts"
WHERE "npm_publish_attempts"."id" = ${'attempt-a'}`,
      ),
    );
    const audit = await runSql(
      Sql.readFirst(
        schema.auditLogs,
        fixture.db`SELECT *
FROM "audit_logs" LIMIT ${1}`,
      ),
    );

    expect(result).toEqual({
      dryRun: false,
      olderThanSeconds: 60,
      limit: 50,
      scanned: 1,
      attemptsUpdated: 1,
      r2Deleted: 1,
      r2Skipped: 0,
    });
    expect(bucket.delete).toHaveBeenCalledWith('packages/widget-1.0.0.tgz');
    expect(attempt).toMatchObject({
      status: 'failed',
      errorCode: 'E_PUBLISH_CLEANED_UP',
      errorMessage: 'publish attempt cleaned up from dashboard',
    });
    expect(audit).toMatchObject({
      eventType: 'maintenance.publish_cleanup',
      actorLabel: 'admin@example.com',
      actorUserId: 'operator-a',
      targetType: 'system',
    });
    expect(parseJson(audit?.payloadJson ?? '{}')).toMatchObject({
      candidateIds: ['attempt-a'],
      r2Deleted: 1,
    });
  });

  it('reaches stuck uploads behind more failed attempts than one run handles', async () => {
    await seedRows(
      fixture.db,
      'npm_publish_attempts',
      Array.from({ length: 60 }, (_, index) => ({
        id: `failed-${index}`,
        packageName: '@acme/widget',
        version: '1.0.0',
        status: 'failed',
        errorCode: 'E_ORIGINAL',
        startedAt: 50,
      })),
    );
    await seedPublishAttempt('attempt-stuck', 'r2_uploaded', '_staging/stuck.tgz');

    await expect(
      cleanupPublishAttempts({ data: { olderThanSeconds: 60, limit: 50, dryRun: false } }),
    ).resolves.toMatchObject({ scanned: 1, attemptsUpdated: 1, r2Deleted: 1 });
    expect(
      fixture.sqliteDb
        .prepare('SELECT error_code AS code, count(*) AS n FROM npm_publish_attempts GROUP BY 1')
        .all(),
    ).toEqual([
      { code: 'E_ORIGINAL', n: 60 },
      { code: 'E_PUBLISH_CLEANED_UP', n: 1 },
    ]);
  });

  it('claims the oldest attempts first', async () => {
    await seedPublishAttempt('attempt-a', 'started', null);
    await seedPublishAttempt('attempt-b', 'started', null);
    fixture.sqliteDb.exec("UPDATE npm_publish_attempts SET started_at = 50 WHERE id = 'attempt-b'");

    await cleanupPublishAttempts({ data: { olderThanSeconds: 60, limit: 1, dryRun: false } });
    expect(
      fixture.sqliteDb.prepare("SELECT id FROM npm_publish_attempts WHERE status = 'failed'").all(),
    ).toEqual([{ id: 'attempt-b' }]);
  });

  it('continues after a failed delete and keeps the object key for the scheduled sweep', async () => {
    await seedPublishAttempt('attempt-a', 'r2_uploaded', '_staging/a.tgz');
    await seedPublishAttempt('attempt-b', 'r2_uploaded', '_staging/b.tgz');
    deleteObject.mockRejectedValueOnce(new Error('R2 unavailable'));

    await expect(
      cleanupPublishAttempts({ data: { olderThanSeconds: 60, limit: 50, dryRun: false } }),
    ).resolves.toMatchObject({ attemptsUpdated: 2, r2Deleted: 1, r2Skipped: 1 });
    expect(
      fixture.sqliteDb
        .prepare("SELECT status, r2_key AS r2Key FROM npm_publish_attempts WHERE id = 'attempt-a'")
        .get(),
    ).toEqual({ status: 'failed', r2Key: '_staging/a.tgz' });
  });

  it('does not delete R2 objects referenced by active attachments', async () => {
    await seedPublishAttempt('attempt-live', 'r2_uploaded', 'packages/widget-1.0.0.tgz');
    await seedPackageVersion(fixture.db, '1.0.0');
    await runSql(
      fixture.db`INSERT INTO "npm_attachments" ${fixture.db.insert({
        id: 'att_live',
        packageName: '@acme/widget',
        version: '1.0.0',
        kind: 'tarball',
        attachmentName: 'widget-1.0.0.tgz',
        contentType: 'application/octet-stream',
        r2Key: 'packages/widget-1.0.0.tgz',
        length: 12,
        sha1: '0123456789abcdef0123456789abcdef01234567',
        sha512Integrity: 'sha512-test',
        createdAt: 100,
      })}`,
    );

    const result = await cleanupPublishAttempts({
      data: { olderThanSeconds: 60, limit: 50, dryRun: false },
    });
    expect(result).toMatchObject({
      dryRun: false,
      scanned: 1,
      attemptsUpdated: 1,
      r2Deleted: 0,
      r2Skipped: 1,
    });
    expect(bucket.delete).not.toHaveBeenCalled();
  });

  it('rejects members with the administrator message before reading anything', async () => {
    fixture.sqlStatements.length = 0;

    await expect(
      cleanupPublishAttempts(
        { data: { dryRun: false } },
        { id: 'member-a', email: 'member@example.com', displayName: null, role: 'member' },
      ),
    ).rejects.toThrow('This action requires an administrator. Ask an admin to change your role.');

    expect(fixture.sqlStatements).toEqual([]);
    expect(bucket.delete).not.toHaveBeenCalled();
  });

  it('redirects anonymous requests to login before reading anything', async () => {
    fixture.sqlStatements.length = 0;

    await expect(cleanupPublishAttempts({ data: { dryRun: false } }, null)).rejects.toMatchObject({
      options: { to: '/login' },
    });

    expect(fixture.sqlStatements).toEqual([]);
  });

  it('rejects invalid input before checking the user', async () => {
    fixture.sqlStatements.length = 0;

    await expect(cleanupPublishAttempts({ data: { limit: 0 } })).rejects.toThrow('limit');
    await expect(cleanupPublishAttempts({ data: { olderThanSeconds: 59 } }, null)).rejects.toThrow(
      'olderThanSeconds',
    );
    await expect(cleanupPublishAttempts({ data: { dryRun: 'yes' } })).rejects.toThrow('dryRun');
    expect(fixture.sqlStatements).toEqual([]);
  });

  it('applies the documented defaults to an empty request', async () => {
    const result = await cleanupPublishAttempts({ data: {} });
    expect(result).toEqual({
      dryRun: true,
      olderThanSeconds: 3600,
      limit: 50,
      scanned: 0,
      attemptsUpdated: 0,
      r2Deleted: 0,
      r2Skipped: 0,
    });
  });

  async function seedPublishAttempt(
    id: string,
    status: 'started' | 'r2_uploaded' | 'failed',
    r2Key: string | null,
  ): Promise<void> {
    await runSql(
      fixture.db`INSERT INTO "npm_publish_attempts" ${fixture.db.insert({
        id,
        packageName: '@acme/widget',
        version: '1.0.0',
        status,
        r2Key,
        startedAt: 100,
      })}`,
    );
  }
});

import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { applySchemaMigrations, db, seedToken, uniqueName } from '../../../test/test-utils.ts';
import { publishAttempts } from './index.ts';

describe('publish attempts schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the publish_attempts table', () => {
    expect(publishAttempts.tableName).toBe('npm_publish_attempts');
  });

  it('applies publish attempt defaults', async () => {
    const id = uniqueName('publish-attempt');
    await runSql(
      db()`INSERT INTO "npm_publish_attempts" ${db().insert({ id, packageName: uniqueName('pkg'), version: '1.0.0' })}`,
    );

    const row = await runSql(
      Sql.first(
        {
          status: publishAttempts.fields.status,
          startedAt: publishAttempts.fields.startedAt,
          finishedAt: publishAttempts.fields.finishedAt,
        },
        db()`SELECT "npm_publish_attempts"."status", "npm_publish_attempts"."started_at" AS "startedAt", "npm_publish_attempts"."finished_at" AS "finishedAt"
FROM "npm_publish_attempts"
WHERE "npm_publish_attempts"."id" = ${id}`,
      ),
    );
    expect(row).toMatchObject({
      status: 'started',
      startedAt: expect.any(Number),
      finishedAt: null,
    });
  });

  it('rejects unsupported statuses and strict type mismatches', async () => {
    const base = uniqueName('bad-publish-attempt');
    await expect(
      runSql(db()`INSERT INTO "npm_publish_attempts" ("id", "package_name", "version", "status")
VALUES (${`${base}-status`}, ${uniqueName('pkg')}, ${'1.0.0'}, ${'queued'})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(db()`INSERT INTO "npm_publish_attempts" ("id", "package_name", "version", "started_at")
VALUES (${`${base}-started`}, ${uniqueName('pkg')}, ${'1.0.0'}, ${'not-an-integer'})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('sets the token reference to null when the token is deleted', async () => {
    const token = await seedToken();
    const id = uniqueName('publish-attempt-token');
    await runSql(
      db()`INSERT INTO "npm_publish_attempts" ${db().insert({
        id,
        packageName: uniqueName('pkg'),
        version: '1.0.0',
        tokenId: token.id,
      })}`,
    );
    await runSql(db()`DELETE FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${token.id}`);

    const row = await runSql(
      Sql.first(
        { tokenId: publishAttempts.fields.tokenId },
        db()`SELECT "npm_publish_attempts"."token_id" AS "tokenId"
FROM "npm_publish_attempts"
WHERE "npm_publish_attempts"."id" = ${id}`,
      ),
    );
    expect(row?.tokenId).toBeNull();
  });

  it('requires a real token when token_id is provided', async () => {
    await expect(
      runSql(
        db()`INSERT INTO "npm_publish_attempts" ${db().insert({
          id: uniqueName('publish-attempt-missing-token'),
          packageName: uniqueName('pkg'),
          version: '1.0.0',
          tokenId: 'missing-token',
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });
});

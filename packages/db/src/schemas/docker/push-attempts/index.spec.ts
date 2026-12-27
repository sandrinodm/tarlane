import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { applySchemaMigrations, db, seedUser, uniqueName } from '../../../test/test-utils.ts';
import { dockerPushAttempts } from './index.ts';

describe('docker push attempts schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the docker push attempts table', () => {
    expect(dockerPushAttempts.tableName).toBe('docker_push_attempts');
  });

  it('records push attempt states', async () => {
    const repositoryName = `team/${uniqueName('push-repo')}`;
    const user = await seedUser();
    const credentialId = uniqueName('push-credential');
    await runSql(
      db()`INSERT INTO "docker_repositories" ${db().insert({ name: repositoryName, normalizedName: repositoryName })}`,
    );
    await runSql(
      db()`INSERT INTO "docker_credentials" ${db().insert({
        id: credentialId,
        name: 'Push credential',
        tokenPrefix: `prefix-${credentialId}`,
        tokenHash: `hash-${credentialId}`,
        tokenMask: `mask-${credentialId}`,
        ownerUserId: user.id,
      })}`,
    );

    const statuses = [
      'started',
      'blob_uploaded',
      'manifest_active',
      'cancelled',
      'failed',
    ] as const;
    await Promise.all(
      statuses.map(async (status) => {
        const id = uniqueName(`push-${status}`);
        await runSql(
          db()`INSERT INTO "docker_push_attempts" ${db().insert({
            id,
            repositoryName,
            reference: 'latest',
            credentialId,
            status,
          })}`,
        );

        const row = await runSql(
          Sql.first(
            { status: dockerPushAttempts.fields.status },
            db()`SELECT "docker_push_attempts"."status"
FROM "docker_push_attempts"
WHERE "docker_push_attempts"."id" = ${id}`,
          ),
        );
        expect(row).toEqual({ status });
      }),
    );

    await expect(
      runSql(db()`INSERT INTO "docker_push_attempts" ("id", "repository_name", "status")
VALUES (${uniqueName('push-bad')}, ${repositoryName}, ${'uploaded'})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });
});

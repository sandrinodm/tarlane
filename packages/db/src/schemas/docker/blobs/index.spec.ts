import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { applySchemaMigrations, db, uniqueName } from '../../../test/test-utils.ts';
import { dockerBlobs } from './index.ts';

function digestFor(_seed: string) {
  return `sha256:${crypto.randomUUID().replaceAll('-', '').padEnd(64, '0').slice(0, 64)}`;
}

describe('docker blobs schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the docker blobs table', () => {
    expect(dockerBlobs.tableName).toBe('docker_blobs');
  });

  it('enforces sha256 digests and non-negative sizes', async () => {
    const digest = digestFor(uniqueName('blob'));
    await runSql(
      db()`INSERT INTO "docker_blobs" ${db().insert({
        digest,
        size: 123,
        r2Key: `docker/blobs/sha256/${digest.slice(7, 9)}/${digest.slice(7)}/data`,
      })}`,
    );

    const row = await runSql(
      Sql.first(
        { digest: dockerBlobs.fields.digest, size: dockerBlobs.fields.size },
        db()`SELECT "docker_blobs"."digest", "docker_blobs"."size"
FROM "docker_blobs"
WHERE "docker_blobs"."digest" = ${digest}`,
      ),
    );
    expect(row).toEqual({ digest, size: 123 });

    await expect(
      runSql(
        db()`INSERT INTO "docker_blobs" ${db().insert({
          digest: digest.replace('sha256', 'sha512'),
          size: 1,
          r2Key: `bad-algo-${digest}`,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "docker_blobs" ${db().insert({
          digest: digestFor(uniqueName('negative')),
          size: -1,
          r2Key: `negative-${digest}`,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });
});

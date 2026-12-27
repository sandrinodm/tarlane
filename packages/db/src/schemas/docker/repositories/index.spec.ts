import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { applySchemaMigrations, db, uniqueName } from '../../../test/test-utils.ts';
import { dockerRepositories } from './index.ts';

describe('docker repositories schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the docker repositories table', () => {
    expect(dockerRepositories.tableName).toBe('docker_repositories');
  });

  it('stores normalized repository names and defaults to private visibility', async () => {
    const name = `team/${uniqueName('api')}`;
    await runSql(
      db()`INSERT INTO "docker_repositories" ${db().insert({
        name,
        normalizedName: name,
      })}`,
    );

    const row = await runSql(
      Sql.first(
        {
          normalizedName: dockerRepositories.fields.normalizedName,
          visibility: dockerRepositories.fields.visibility,
          createdAt: dockerRepositories.fields.createdAt,
          updatedAt: dockerRepositories.fields.updatedAt,
        },
        db()`SELECT "docker_repositories"."normalized_name" AS "normalizedName",
  "docker_repositories"."visibility",
  "docker_repositories"."created_at" AS "createdAt",
  "docker_repositories"."updated_at" AS "updatedAt"
FROM "docker_repositories"
WHERE "docker_repositories"."name" = ${name}`,
      ),
    );
    expect(row).toMatchObject({
      normalizedName: name,
      visibility: 'private',
      createdAt: expect.any(Number),
      updatedAt: expect.any(Number),
    });
  });

  it('rejects path traversal, uppercase names, and mismatched normalized names', async () => {
    const base = uniqueName('repo');
    await expect(
      runSql(
        db()`INSERT INTO "docker_repositories" ${db().insert({ name: `team/${base}/../api`, normalizedName: `team/${base}/../api` })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "docker_repositories" ${db().insert({ name: `Team/${base}`, normalizedName: `team/${base}` })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "docker_repositories" ${db().insert({ name: `team/${base}`, normalizedName: `team/${base}-other` })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });
});

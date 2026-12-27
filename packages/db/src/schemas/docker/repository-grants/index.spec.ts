import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { applySchemaMigrations, db, seedUser, uniqueName } from '../../../test/test-utils.ts';
import { dockerRepositoryGrants } from './index.ts';

/**
 * Generates a grant id for schema tests.
 */
function grantId() {
  return `drg_${crypto.randomUUID().replaceAll('-', '').slice(0, 21)}`;
}

/**
 * Inserts a Docker repository and returns its name.
 */
async function seedRepository() {
  const name = `team/${uniqueName('repo').toLowerCase()}`;
  await runSql(
    db()`INSERT INTO "docker_repositories" ${db().insert({ name, normalizedName: name, namespace: 'team' })}`,
  );
  return name;
}

describe('docker repository grants schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the docker_repository_grants table', () => {
    expect(dockerRepositoryGrants.tableName).toBe('docker_repository_grants');
  });

  it('stores repository and namespace grants with a maintainer default', async () => {
    const user = await seedUser();
    const repository = await seedRepository();
    const id = grantId();
    await runSql(
      db()`INSERT INTO "docker_repository_grants" ${db().insert({ id, userId: user.id, repositoryName: repository })}`,
    );
    await runSql(
      db()`INSERT INTO "docker_repository_grants" ${db().insert({ id: grantId(), userId: user.id, namespace: 'team', role: 'owner' })}`,
    );

    const rows = await runSql(
      Sql.readRows(
        dockerRepositoryGrants,
        db()`SELECT *
FROM "docker_repository_grants"
WHERE "docker_repository_grants"."user_id" = ${user.id}`,
      ),
    );
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === id)?.role).toBe('maintainer');
  });

  it('requires exactly one target and a valid namespace', async () => {
    const user = await seedUser();
    const repository = await seedRepository();

    await expect(
      runSql(
        db()`INSERT INTO "docker_repository_grants" ${db().insert({ id: grantId(), userId: user.id })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await expect(
      runSql(
        db()`INSERT INTO "docker_repository_grants" ${db().insert({ id: grantId(), userId: user.id, repositoryName: repository, namespace: 'team' })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await expect(
      runSql(
        db()`INSERT INTO "docker_repository_grants" ${db().insert({ id: grantId(), userId: user.id, namespace: 'Team/*' })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it.each(['.', '..', '-x', 'x-', 'a..b', 'a._b', 'a-.b', 'a_-b', 'a___b', 'Team', 'a/b', ''])(
    'rejects the invalid namespace %j',
    async (namespace) => {
      const user = await seedUser();
      await expect(
        runSql(
          db()`INSERT INTO "docker_repository_grants" ${db().insert({ id: grantId(), userId: user.id, namespace })}`,
        ),
      ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    },
  );

  it.each(['team', 'a.b', 'a_b', 'a__b', 'a-b', 'a---b', 'x1.y2-z3'])(
    'accepts the valid namespace %j',
    async (namespace) => {
      const user = await seedUser();
      await expect(
        runSql(
          db()`INSERT INTO "docker_repository_grants" ${db().insert({ id: grantId(), userId: user.id, namespace })}`,
        ),
      ).resolves.toBeDefined();
    },
  );

  it('rejects duplicates and cascades with the user and the repository', async () => {
    const user = await seedUser();
    const other = await seedUser();
    const repository = await seedRepository();
    await runSql(
      db()`INSERT INTO "docker_repository_grants" ${db().insert({ id: grantId(), userId: user.id, repositoryName: repository })}`,
    );
    await expect(
      runSql(
        db()`INSERT INTO "docker_repository_grants" ${db().insert({ id: grantId(), userId: user.id, repositoryName: repository })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await runSql(
      db()`INSERT INTO "docker_repository_grants" ${db().insert({ id: grantId(), userId: other.id, repositoryName: repository })}`,
    );

    await runSql(db()`DELETE FROM "users"
WHERE "users"."id" = ${user.id}`);
    expect(
      await runSql(
        Sql.readRows(
          dockerRepositoryGrants,
          db()`SELECT *
FROM "docker_repository_grants"
WHERE "docker_repository_grants"."user_id" = ${user.id}`,
        ),
      ),
    ).toHaveLength(0);

    await runSql(db()`DELETE FROM "docker_repositories"
WHERE "docker_repositories"."name" = ${repository}`);
    expect(
      await runSql(
        Sql.readRows(
          dockerRepositoryGrants,
          db()`SELECT *
FROM "docker_repository_grants"
WHERE "docker_repository_grants"."user_id" = ${other.id}`,
        ),
      ),
    ).toHaveLength(0);
  });
});

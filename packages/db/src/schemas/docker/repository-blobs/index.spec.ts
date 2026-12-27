import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { applySchemaMigrations, db, uniqueName } from '../../../test/test-utils.ts';
import { dockerRepositoryBlobs } from './index.ts';

function digestFor(_seed: string) {
  return `sha256:${crypto.randomUUID().replaceAll('-', '').padEnd(64, '0').slice(0, 64)}`;
}

async function seedRepositoryBlob(suffix: string) {
  const repositoryName = `team/${uniqueName(`repo-${suffix}`)}`;
  const digest = digestFor(uniqueName(`blob-${suffix}`));
  await runSql(
    db()`INSERT INTO "docker_repositories" ${db().insert({ name: repositoryName, normalizedName: repositoryName })}`,
  );
  await runSql(
    db()`INSERT INTO "docker_blobs" ${db().insert({
      digest,
      size: 1,
      r2Key: `docker/blobs/sha256/${digest.slice(7, 9)}/${digest.slice(7)}/data`,
    })}`,
  );
  await runSql(
    db()`INSERT INTO "docker_repository_blobs" ${db().insert({ repositoryName, blobDigest: digest })}`,
  );

  return { repositoryName, digest };
}

describe('docker repository blobs schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the docker repository blobs table', () => {
    expect(dockerRepositoryBlobs.tableName).toBe('docker_repository_blobs');
  });

  it('links repositories to blobs and cascades with either side', async () => {
    const repositoryCascade = await seedRepositoryBlob('repository-cascade');
    const blobCascade = await seedRepositoryBlob('blob-cascade');

    await runSql(db()`DELETE FROM "docker_repositories"
WHERE "docker_repositories"."name" = ${repositoryCascade.repositoryName}`);
    const afterRepositoryDelete = await runSql(
      Sql.first(
        { blobDigest: dockerRepositoryBlobs.fields.blobDigest },
        db()`SELECT "docker_repository_blobs"."blob_digest" AS "blobDigest"
FROM "docker_repository_blobs"
WHERE (("docker_repository_blobs"."repository_name" = ${repositoryCascade.repositoryName}) AND ("docker_repository_blobs"."blob_digest" = ${repositoryCascade.digest}))`,
      ),
    );
    expect(afterRepositoryDelete).toBeUndefined();

    await runSql(db()`DELETE FROM "docker_blobs"
WHERE "docker_blobs"."digest" = ${blobCascade.digest}`);
    const afterBlobDelete = await runSql(
      Sql.first(
        { blobDigest: dockerRepositoryBlobs.fields.blobDigest },
        db()`SELECT "docker_repository_blobs"."blob_digest" AS "blobDigest"
FROM "docker_repository_blobs"
WHERE (("docker_repository_blobs"."repository_name" = ${blobCascade.repositoryName}) AND ("docker_repository_blobs"."blob_digest" = ${blobCascade.digest}))`,
      ),
    );
    expect(afterBlobDelete).toBeUndefined();
  });
});

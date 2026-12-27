import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { applySchemaMigrations, db, uniqueName } from '../../../test/test-utils.ts';
import { dockerManifests } from './index.ts';

function digestFor(_seed: string) {
  return `sha256:${crypto.randomUUID().replaceAll('-', '').padEnd(64, '0').slice(0, 64)}`;
}

describe('docker manifests schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the docker manifests table', () => {
    expect(dockerManifests.tableName).toBe('docker_manifests');
  });

  it('enforces digest, media type, size, and repository cascade', async () => {
    const repositoryName = `team/${uniqueName('manifest-repo')}`;
    const digest = digestFor(uniqueName('manifest'));
    await runSql(
      db()`INSERT INTO "docker_repositories" ${db().insert({ name: repositoryName, normalizedName: repositoryName })}`,
    );
    await runSql(
      db()`INSERT INTO "docker_manifests" ${db().insert({
        repositoryName,
        digest,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        size: 123,
        manifestJson: JSON.stringify({ schemaVersion: 2 }),
        r2Key: `docker/manifests/${repositoryName}/${digest}.json`,
      })}`,
    );

    await expect(
      runSql(
        db()`INSERT INTO "docker_manifests" ${db().insert({
          repositoryName,
          digest: digest.replace('sha256', 'sha512'),
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          size: 1,
          manifestJson: JSON.stringify({ schemaVersion: 2 }),
          r2Key: `docker/manifests/${repositoryName}/bad-digest.json`,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "docker_manifests" ${db().insert({
          repositoryName,
          digest: digestFor(uniqueName('negative-manifest')),
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          size: -1,
          manifestJson: JSON.stringify({ schemaVersion: 2 }),
          r2Key: `docker/manifests/${repositoryName}/negative.json`,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await runSql(db()`DELETE FROM "docker_repositories"
WHERE "docker_repositories"."name" = ${repositoryName}`);

    const row = await runSql(
      Sql.first(
        { digest: dockerManifests.fields.digest },
        db()`SELECT "docker_manifests"."digest"
FROM "docker_manifests"
WHERE "docker_manifests"."digest" = ${digest}`,
      ),
    );
    expect(row).toBeUndefined();
  });

  it('can mark manifests as deleted without removing the row', async () => {
    const repositoryName = `team/${uniqueName('deleted-manifest-repo')}`;
    const digest = digestFor(uniqueName('deleted-manifest'));
    await runSql(
      db()`INSERT INTO "docker_repositories" ${db().insert({ name: repositoryName, normalizedName: repositoryName })}`,
    );
    await runSql(
      db()`INSERT INTO "docker_manifests" ${db().insert({
        repositoryName,
        digest,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        size: 10,
        manifestJson: JSON.stringify({ schemaVersion: 2 }),
        r2Key: `docker/manifests/${repositoryName}/${digest}.json`,
      })}`,
    );

    await runSql(db()`UPDATE "docker_manifests" SET "deleted_at" = ${1_800_000_000}
WHERE "docker_manifests"."digest" = ${digest}`);

    const row = await runSql(
      Sql.first(
        { deletedAt: dockerManifests.fields.deletedAt },
        db()`SELECT "docker_manifests"."deleted_at" AS "deletedAt"
FROM "docker_manifests"
WHERE "docker_manifests"."digest" = ${digest}`,
      ),
    );
    expect(row).toEqual({ deletedAt: 1_800_000_000 });
  });
});

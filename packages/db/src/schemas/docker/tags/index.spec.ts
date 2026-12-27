import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { applySchemaMigrations, db, uniqueName } from '../../../test/test-utils.ts';
import { dockerTags } from './index.ts';

function digestFor(_seed: string) {
  return `sha256:${crypto.randomUUID().replaceAll('-', '').padEnd(64, '0').slice(0, 64)}`;
}

describe('docker tags schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the docker tags table', () => {
    expect(dockerTags.tableName).toBe('docker_tags');
  });

  it('maps one repository tag to one manifest digest', async () => {
    const repositoryName = `team/${uniqueName('tag-repo')}`;
    const digest = digestFor(uniqueName('tag-manifest'));
    await runSql(
      db()`INSERT INTO "docker_repositories" ${db().insert({ name: repositoryName, normalizedName: repositoryName })}`,
    );
    await runSql(
      db()`INSERT INTO "docker_manifests" ${db().insert({
        repositoryName,
        digest,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        size: 100,
        manifestJson: JSON.stringify({ schemaVersion: 2 }),
        r2Key: `docker/manifests/${repositoryName}/${digest}.json`,
      })}`,
    );
    await runSql(
      db()`INSERT INTO "docker_tags" ${db().insert({ repositoryName, tag: 'latest', manifestDigest: digest })}`,
    );

    const row = await runSql(
      Sql.first(
        { manifestDigest: dockerTags.fields.manifestDigest },
        db()`SELECT "docker_tags"."manifest_digest" AS "manifestDigest"
FROM "docker_tags"
WHERE "docker_tags"."tag" = ${'latest'}`,
      ),
    );
    expect(row).toEqual({ manifestDigest: digest });

    await expect(
      runSql(
        db()`INSERT INTO "docker_tags" ${db().insert({ repositoryName, tag: 'latest', manifestDigest: digest })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });
});

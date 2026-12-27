import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { applySchemaMigrations, db, uniqueName } from '../../../test/test-utils.ts';
import { dockerManifestDescriptors } from './index.ts';

function digestFor(_seed: string) {
  return `sha256:${crypto.randomUUID().replaceAll('-', '').padEnd(64, '0').slice(0, 64)}`;
}

async function seedRepositoryWithManifest() {
  const repositoryName = `team/${uniqueName('descriptor-repo')}`;
  const manifestDigest = digestFor('manifest');
  await runSql(
    db()`INSERT INTO "docker_repositories" ${db().insert({ name: repositoryName, normalizedName: repositoryName })}`,
  );
  await runSql(
    db()`INSERT INTO "docker_manifests" ${db().insert({
      repositoryName,
      digest: manifestDigest,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      size: 100,
      manifestJson: JSON.stringify({ schemaVersion: 2 }),
      r2Key: `docker/manifests/${repositoryName}/${manifestDigest}.json`,
    })}`,
  );

  return { repositoryName, manifestDigest };
}

describe('docker manifest descriptors schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the docker manifest descriptors table', () => {
    expect(dockerManifestDescriptors.tableName).toBe('docker_manifest_descriptors');
  });

  it('links a manifest to blob descriptors and child manifest descriptors', async () => {
    const { repositoryName, manifestDigest } = await seedRepositoryWithManifest();
    const childManifestDigest = digestFor('child-manifest');
    const blobDigest = digestFor('blob');

    await runSql(
      db()`INSERT INTO "docker_manifests" ${db().insert({
        repositoryName,
        digest: childManifestDigest,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        size: 200,
        manifestJson: JSON.stringify({ schemaVersion: 2 }),
        r2Key: `docker/manifests/${repositoryName}/${childManifestDigest}.json`,
      })}`,
    );
    await runSql(
      db()`INSERT INTO "docker_blobs" ${db().insert({
        digest: blobDigest,
        size: 10,
        r2Key: `docker/blobs/sha256/${blobDigest.slice(7, 9)}/${blobDigest.slice(7)}/data`,
      })}`,
    );

    await runSql(
      db()`INSERT INTO "docker_manifest_descriptors" ${db().insert({
        repositoryName,
        manifestDigest,
        targetKind: 'manifest',
        targetDigest: childManifestDigest,
        purpose: 'manifest',
        position: 0,
        size: 200,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        platformJson: JSON.stringify({ os: 'linux', architecture: 'amd64' }),
      })}`,
    );
    await runSql(
      db()`INSERT INTO "docker_manifest_descriptors" ${db().insert({
        repositoryName,
        manifestDigest,
        targetKind: 'blob',
        targetDigest: blobDigest,
        purpose: 'config',
        position: 0,
        size: 10,
        mediaType: 'application/vnd.oci.image.config.v1+json',
      })}`,
    );

    const rows = await runSql(
      Sql.rows(
        {
          targetKind: dockerManifestDescriptors.fields.targetKind,
          targetDigest: dockerManifestDescriptors.fields.targetDigest,
          purpose: dockerManifestDescriptors.fields.purpose,
        },
        db()`SELECT "docker_manifest_descriptors"."target_kind" AS "targetKind", "docker_manifest_descriptors"."target_digest" AS "targetDigest", "docker_manifest_descriptors"."purpose"
FROM "docker_manifest_descriptors"
WHERE "docker_manifest_descriptors"."repository_name" = ${repositoryName}`,
      ),
    );
    expect(rows).toEqual(
      expect.arrayContaining([
        { targetKind: 'manifest', targetDigest: childManifestDigest, purpose: 'manifest' },
        { targetKind: 'blob', targetDigest: blobDigest, purpose: 'config' },
      ]),
    );
  });

  it('cascades descriptor rows when the owning manifest is deleted', async () => {
    const { repositoryName, manifestDigest } = await seedRepositoryWithManifest();
    const blobDigest = digestFor('cascade-blob');
    await runSql(
      db()`INSERT INTO "docker_manifest_descriptors" ${db().insert({
        repositoryName,
        manifestDigest,
        targetKind: 'blob',
        targetDigest: blobDigest,
        purpose: 'layer',
        position: 0,
      })}`,
    );

    await runSql(db()`DELETE FROM "docker_manifests"
WHERE (("docker_manifests"."repository_name" = ${repositoryName}) AND ("docker_manifests"."digest" = ${manifestDigest}))`);

    const row = await runSql(
      Sql.first(
        { targetDigest: dockerManifestDescriptors.fields.targetDigest },
        db()`SELECT "docker_manifest_descriptors"."target_digest" AS "targetDigest"
FROM "docker_manifest_descriptors"
WHERE "docker_manifest_descriptors"."target_digest" = ${blobDigest}`,
      ),
    );
    expect(row).toBeUndefined();
  });

  it('allows a config and the first layer to share a digest, but not a duplicate purpose and position', async () => {
    const { repositoryName, manifestDigest } = await seedRepositoryWithManifest();
    const emptyJson = digestFor('empty-json');
    const descriptor = (purpose: 'config' | 'layer', position: number) =>
      runSql(
        db()`INSERT INTO "docker_manifest_descriptors" ${db().insert({
          repositoryName,
          manifestDigest,
          targetKind: 'blob',
          targetDigest: emptyJson,
          purpose,
          position,
        })}`,
      );
    await descriptor('config', 0);
    await descriptor('layer', 0);
    await expect(descriptor('layer', 0)).rejects.toThrow(
      expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }),
    );
  });
});

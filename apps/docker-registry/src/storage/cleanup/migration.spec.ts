import { applyD1Migrations } from 'cloudflare:test';
import { expect, it } from 'vitest';

import { testEnv } from '../../test/docker-auth.ts';
import { runDocker } from '../../test/run.ts';
import { runDockerCleanup } from './index.ts';

const migration = '20261111100000_docker_review_fixes.sql';
const repository = 'cleanup/pre-migration';
const futureExpiry = 4_102_444_800;
const digest = (char: string) => `sha256:${char.repeat(64)}`;

it('recovers pre-migration terminal chunks through healthy cleanup without deleting published or active objects', async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS.filter((entry) => entry.name < migration),
  );
  await testEnv.DB.prepare('INSERT INTO docker_repositories (name, normalized_name) VALUES (?, ?)')
    .bind(repository, repository)
    .run();

  const blobKey = 'docker/uploads/legacy-committed/data.chunks/shared-blob';
  const manifestKey = 'docker/uploads/legacy-cancelled/data.chunks/shared-manifest';
  const activeSharedKey = 'docker/uploads/legacy-active-shared';
  // The bucket is shared with npm: a recorded key outside the upload namespace is never queued.
  const foreignKey = 'packages/x.tgz';
  const leftovers: Array<string> = [];
  const activeKeys: Array<string> = [];
  const statuses = ['committed', 'cancelled', 'failed', 'started', 'receiving'] as const;
  await testEnv.DB.batch(
    statuses.map((status) => {
      const key = `docker/uploads/legacy-${status}/data`;
      // A legacy chunk key under the upload namespace but outside the session prefix.
      const chunks = [`${key}.chunks/1-0`, `docker/uploads/legacy-recorded-${status}`];
      const active = status === 'started' || status === 'receiving';
      (active ? activeKeys : leftovers).push(key, ...chunks);
      const recorded = active
        ? [...chunks, activeSharedKey]
        : [...chunks, blobKey, manifestKey, activeSharedKey, foreignKey];
      return testEnv.DB.prepare(`
        INSERT INTO docker_uploads (id, repository_name, status, r2_key, r2_chunks_json, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).bind(
        status,
        repository,
        status,
        key,
        JSON.stringify(recorded.map((chunk, offset) => ({ key: chunk, offset, size: 1 }))),
        futureExpiry,
      );
    }),
  );

  // The first registry versions streamed through R2 multipart: no chunk list,
  // the upload completed at the session key itself. A committed session whose
  // final delete failed keeps that object; a cancelled one keeps an incomplete
  // multipart upload, and (here) an object at its key as well.
  const multipart: Record<string, string> = {};
  await Promise.all(
    (['committed', 'cancelled'] as const).map(async (status) => {
      const key = `docker/uploads/legacy-multipart-${status}/data`;
      const upload = await testEnv.BUCKET.createMultipartUpload(key);
      const part = await upload.uploadPart(1, 'multipart bytes');
      if (status === 'committed') {
        await upload.complete([part]);
      } else {
        await testEnv.BUCKET.put(key, 'temporary bytes');
      }

      multipart[status] = upload.uploadId;
      leftovers.push(key);
      await testEnv.DB.prepare(`
        INSERT INTO docker_uploads (id, repository_name, status, r2_key, r2_multipart_upload_id, r2_parts_json, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
        .bind(
          `multipart-${status}`,
          repository,
          status,
          key,
          upload.uploadId,
          JSON.stringify([{ partNumber: 1, etag: part.etag }]),
          futureExpiry,
        )
        .run();
    }),
  );

  await testEnv.DB.prepare('INSERT INTO docker_blobs (digest, size, r2_key) VALUES (?, 1, ?)')
    .bind(digest('b'), blobKey)
    .run();
  await testEnv.DB.prepare(`
    INSERT INTO docker_manifests (repository_name, digest, media_type, size, manifest_json, r2_key)
    VALUES (?, ?, 'application/vnd.oci.image.manifest.v1+json', 2, '{}', ?)
  `)
    .bind(repository, digest('c'), manifestKey)
    .run();
  const protectedKeys = [blobKey, manifestKey, activeSharedKey, foreignKey, ...activeKeys];
  await Promise.all(
    [...leftovers.filter((item) => !item.includes('legacy-multipart-')), ...protectedKeys].map(
      (item) => testEnv.BUCKET.put(item, 'temporary bytes'),
    ),
  );

  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  const { now } = (await testEnv.DB.prepare('SELECT unixepoch() AS now').first<{
    now: number;
  }>()) ?? { now: 0 };
  expect(now).toBeGreaterThan(0);
  await expect(
    testEnv.DB.prepare('SELECT COUNT(*) AS count FROM docker_object_deletions WHERE object_key = ?')
      .bind(foreignKey)
      .first(),
  ).resolves.toEqual({ count: 0 });
  const results = [
    await runDocker(testEnv, runDockerCleanup(now + 2 * 60 * 60)),
    await runDocker(testEnv, runDockerCleanup(now + 2 * 60 * 60 + 1)),
    await runDocker(testEnv, runDockerCleanup(now + 2 * 60 * 60 + 2)),
  ];
  expect(results.reduce((total, result) => total + result.deletedObjects, 0)).toBe(
    leftovers.length,
  );
  await Promise.all(leftovers.map((item) => expect(testEnv.BUCKET.head(item)).resolves.toBeNull()));
  await Promise.all(
    protectedKeys.map((item) => expect(testEnv.BUCKET.head(item)).resolves.not.toBeNull()),
  );

  // The cancelled session's incomplete multipart upload was aborted, and both
  // sessions dropped their upload ids once R2 confirmed it.
  expect(results.reduce((total, result) => total + result.abortedMultipartUploads, 0)).toBe(2);
  await expect(
    testEnv.BUCKET.resumeMultipartUpload(
      'docker/uploads/legacy-multipart-cancelled/data',
      multipart.cancelled ?? '',
    ).uploadPart(2, 'late part'),
  ).rejects.toThrow(/./);
  await expect(
    testEnv.DB.prepare(
      "SELECT id, r2_multipart_upload_id, r2_parts_json FROM docker_uploads WHERE id LIKE 'multipart-%' ORDER BY id",
    ).all(),
  ).resolves.toMatchObject({
    results: [
      { id: 'multipart-cancelled', r2_multipart_upload_id: null, r2_parts_json: '[]' },
      { id: 'multipart-committed', r2_multipart_upload_id: null, r2_parts_json: '[]' },
    ],
  });
  // Sessions terminal at migration time had their cleanup registered: none is
  // flagged again by the deploy-window catch-up.
  expect(results.reduce((total, result) => total + result.flaggedUploads, 0)).toBe(0);
  const active = await testEnv.DB.prepare(`
    SELECT id, status, cleanup_pending FROM docker_uploads WHERE status IN ('started', 'receiving') ORDER BY id
  `).all();
  expect(active.results).toEqual([
    { id: 'receiving', status: 'receiving', cleanup_pending: 0 },
    { id: 'started', status: 'started', cleanup_pending: 0 },
  ]);
  expect(
    (await testEnv.DB.prepare('SELECT object_key FROM docker_object_deletions').all()).results,
  ).toEqual([]);
});

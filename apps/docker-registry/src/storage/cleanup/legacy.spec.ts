import { Effect } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';

import type { Env } from '../../env.ts';

import { beforeD1Statement } from '../../test/d1-spy.ts';
import { applyDockerTestMigrations, testEnv } from '../../test/docker-auth.ts';
import { overrideR2 } from '../../test/r2-spy.ts';
import { runDocker } from '../../test/run.ts';
import { UploadSessions } from '../uploads/index.ts';
import { runDockerCleanup } from './index.ts';

/**
 * A run time past the grace period queued objects wait for, in Unix seconds.
 */
function afterGrace(): number {
  return Math.floor(Date.now() / 1000) + 2 * 60 * 60;
}

/**
 * Wraps `testEnv` so the deploy-window catch-up query throws.
 */
function withoutCatchUp(): Env {
  return beforeD1Statement(
    testEnv,
    (query) => query.includes('RETURNING cleanup_pending'),
    async () => {
      throw new Error('injected catch-up failure');
    },
  );
}

/**
 * Reads the `writer_done` flag for a queued object deletion key.
 */
function queuedWriterDone(key: string) {
  return testEnv.DB.prepare('SELECT writer_done FROM docker_object_deletions WHERE object_key = ?')
    .bind(key)
    .first();
}

/**
 * Runs an async callback sequentially over an array of items.
 */
function runSequentially<T>(
  items: ReadonlyArray<T>,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  return items.reduce((chain, item) => chain.then(() => fn(item)), Promise.resolve());
}

async function seedRepository(name: string) {
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
  )
    .bind(name, name)
    .run();
}

describe('Docker cleanup of legacy upload state', () => {
  beforeAll(applyDockerTestMigrations);

  it('preserves shared legacy keys through cancellation and expiry until their last active owner ends', async () => {
    const repository = 'cleanup/shared-legacy';
    const firstKey = `docker/uploads/${repository}/first/data`;
    const lastKey = `docker/uploads/${repository}/last/data`;
    const shared = [`${firstKey}.chunks/shared`, `docker/uploads/${repository}/outside`, lastKey];
    const published = `${firstKey}.chunks/published`;
    const foreign = 'packages/shared-legacy.tgz';
    const privateChunk = `docker/uploads/${repository}/private`;
    await seedRepository(repository);
    await testEnv.DB.prepare('INSERT INTO docker_blobs (digest, size, r2_key) VALUES (?, 1, ?)')
      .bind(`sha256:${'a'.repeat(64)}`, published)
      .run();

    const sessions = [
      { id: 'first', key: firstKey, chunks: [...shared, privateChunk, published, foreign] },
      { id: 'last', key: lastKey, chunks: [...shared, published, foreign] },
    ];
    await testEnv.DB.batch(
      sessions.map(({ id, key, chunks }) =>
        testEnv.DB.prepare(`
          INSERT INTO docker_uploads (id, repository_name, status, r2_key, r2_chunks_json, expires_at)
          VALUES (?, ?, 'receiving', ?, ?, 4102444800)
        `).bind(
          id,
          repository,
          key,
          JSON.stringify(chunks.map((chunkKey, offset) => ({ key: chunkKey, offset, size: 1 }))),
        ),
      ),
    );

    await Promise.all(
      [...shared, firstKey, privateChunk, published, foreign].map((item) =>
        testEnv.BUCKET.put(item, 'x'),
      ),
    );

    await runDocker(
      testEnv,
      UploadSessions.use((uploads) =>
        uploads
          .get(repository, 'first')
          .pipe(
            Effect.flatMap((upload) =>
              upload === null ? Effect.die('missing fixture') : uploads.cancel(upload),
            ),
          ),
      ),
    );
    const now = afterGrace();
    await runDocker(testEnv, runDockerCleanup(now));
    await expect(testEnv.BUCKET.head(firstKey)).resolves.toBeNull();
    await expect(testEnv.BUCKET.head(privateChunk)).resolves.toBeNull();
    await Promise.all(
      [...shared, published, foreign].map((item) =>
        expect(testEnv.BUCKET.head(item)).resolves.not.toBeNull(),
      ),
    );

    await testEnv.DB.prepare("UPDATE docker_uploads SET expires_at = 1 WHERE id = 'last'").run();
    await runDocker(testEnv, runDockerCleanup(now + 1));
    await Promise.all(shared.map((item) => expect(testEnv.BUCKET.head(item)).resolves.toBeNull()));
    await Promise.all(
      [published, foreign].map((item) => expect(testEnv.BUCKET.head(item)).resolves.not.toBeNull()),
    );

    await expect(
      testEnv.DB.prepare(
        "SELECT COUNT(*) AS count FROM docker_upload_chunk_objects WHERE upload_id IN ('first', 'last')",
      ).first(),
    ).resolves.toEqual({ count: 0 });
  });

  it('flags a session that pre-migration code ended after the migration, exactly once', async () => {
    const repository = 'cleanup/deploy-window';
    const key = (id: string) => `docker/uploads/${repository}/${id}/data`;
    await seedRepository(repository);
    // Started under the current schema (the trigger records its chunk), then ended
    // by code from before the migration: no cleanup flag, no generation bump.
    await testEnv.DB.batch(
      ['window-committed', 'window-empty'].map((id) => {
        const chunks =
          id === 'window-empty' ? [] : [{ key: `${key(id)}.chunks/1-0`, offset: 0, size: 5 }];
        return testEnv.DB.prepare(
          `
            INSERT INTO docker_uploads (id, repository_name, status, r2_key, r2_chunks_json, expires_at)
            VALUES (?, ?, 'receiving', ?, ?, 4102444800)
          `,
        ).bind(id, repository, key(id), JSON.stringify(chunks));
      }),
    );

    await testEnv.DB.prepare(
      `UPDATE docker_uploads SET status = CASE id WHEN 'window-empty' THEN 'cancelled' ELSE 'committed' END
       WHERE repository_name = ?`,
    )
      .bind(repository)
      .run();
    await testEnv.BUCKET.put(`${key('window-committed')}.chunks/1-0`, 'chunk');
    await testEnv.BUCKET.put(`${key('window-committed')}.chunks/2-5-unrecorded`, 'chunk');
    const sessions = () =>
      testEnv.DB.prepare(
        'SELECT id, cleanup_pending, cleanup_generation FROM docker_uploads WHERE repository_name = ? ORDER BY id',
      )
        .bind(repository)
        .all();

    const result = await runDocker(testEnv, runDockerCleanup(afterGrace()));
    expect(result.flaggedUploads).toBeGreaterThanOrEqual(1);
    await expect(
      testEnv.BUCKET.list({ prefix: `${key('window-committed')}.chunks/` }),
    ).resolves.toMatchObject({
      objects: [],
    });
    await expect(sessions()).resolves.toMatchObject({
      results: [
        { id: 'window-committed', cleanup_pending: 0, cleanup_generation: 1 },
        { id: 'window-empty', cleanup_pending: 0, cleanup_generation: 1 },
      ],
    });

    // Off generation zero, neither session is flagged again.
    await runDocker(testEnv, runDockerCleanup(afterGrace() + 60 * 60));
    await expect(sessions()).resolves.toMatchObject({
      results: [
        { id: 'window-committed', cleanup_pending: 0, cleanup_generation: 1 },
        { id: 'window-empty', cleanup_pending: 0, cleanup_generation: 1 },
      ],
    });
  });

  it('deletes all 201 completed deploy-window multipart objects when catch-up and abort select different sessions', async () => {
    const repository = 'cleanup/window-order';
    const now = Math.floor(Date.now() / 1000);
    const count = 201;
    await seedRepository(repository);
    await runSequentially(
      Array.from({ length: count }, (_, index) => index),
      async (index) => {
        const id = `window-order-${String(index).padStart(4, '0')}`;
        // The last id is outside catch-up's first 200 but first in the abort order.
        await seedCompletedMultipart(repository, id, now - 2 * 60 * 60 - index);
      },
    );

    const first = await runDocker(testEnv, runDockerCleanup(now));
    const outsideCatchUp = await testEnv.DB.prepare(
      'SELECT cleanup_generation, cleanup_pending, r2_multipart_upload_id FROM docker_uploads WHERE id = ?',
    )
      .bind('window-order-0200')
      .first();
    const queued = await testEnv.DB.prepare(
      'SELECT writer_done FROM docker_object_deletions WHERE object_key = ?',
    )
      .bind(`docker/uploads/${repository}/window-order-0200/data`)
      .first();

    await runSequentially(
      Array.from({ length: 10 }, (_, index) => index + 1),
      async (hour) => {
        await runDocker(testEnv, runDockerCleanup(now + hour * 60 * 60));
      },
    );

    await runDocker(testEnv, runDockerCleanup(now + 3 * 24 * 60 * 60));

    await expect(
      testEnv.BUCKET.list({ prefix: `docker/uploads/${repository}/` }),
    ).resolves.toMatchObject({
      objects: [],
    });
    expect(first).toMatchObject({ flaggedUploads: 200, abortedMultipartUploads: 40 });
    expect(outsideCatchUp).toEqual({
      cleanup_generation: 0,
      cleanup_pending: 0,
      r2_multipart_upload_id: null,
    });
    expect(queued).toEqual({ writer_done: 1 });
    await expect(
      testEnv.DB.prepare(
        'SELECT COUNT(*) AS count FROM docker_uploads WHERE repository_name = ? AND r2_multipart_upload_id IS NOT NULL',
      )
        .bind(repository)
        .first('count'),
    ).resolves.toBe(0);
  }, 120_000);

  it('deletes a completed deploy-window object after catch-up fails while multipart abort succeeds', async () => {
    const repository = 'cleanup/window-failure';
    const id = 'window-failure';
    const key = `docker/uploads/${repository}/${id}/data`;
    const now = Math.floor(Date.now() / 1000);
    await seedRepository(repository);
    await seedCompletedMultipart(repository, id, now - 2 * 60 * 60);
    const failing = beforeD1Statement(
      testEnv,
      (query) => query.includes('RETURNING cleanup_pending'),
      async () => {
        throw new Error('injected catch-up failure');
      },
    );
    const first = await runDocker(failing, runDockerCleanup(now));
    const state = await testEnv.DB.prepare(
      'SELECT cleanup_generation, cleanup_pending, r2_multipart_upload_id FROM docker_uploads WHERE id = ?',
    )
      .bind(id)
      .first();
    const queued = await testEnv.DB.prepare(
      'SELECT writer_done FROM docker_object_deletions WHERE object_key = ?',
    )
      .bind(key)
      .first();
    // The queue's grace period still protects the completed object on this run.
    await expect(testEnv.BUCKET.head(key)).resolves.not.toBeNull();

    await runSequentially([1, 2, 3], async (hour) => {
      await runDocker(testEnv, runDockerCleanup(now + hour * 60 * 60));
    });

    await runDocker(testEnv, runDockerCleanup(now + 3 * 24 * 60 * 60));

    await expect(testEnv.BUCKET.head(key)).resolves.toBeNull();
    expect(first).toMatchObject({ flaggedUploads: 0, abortedMultipartUploads: 1 });
    expect(state).toEqual({
      cleanup_generation: 0,
      cleanup_pending: 0,
      r2_multipart_upload_id: null,
    });
    expect(queued).toEqual({ writer_done: 1 });
  });

  it('retains multipart evidence when registering its object fails and retries the whole batch later', async () => {
    const repository = 'cleanup/window-atomic';
    const id = 'window-atomic';
    const key = `docker/uploads/${repository}/${id}/data`;
    const now = Math.floor(Date.now() / 1000);
    await seedRepository(repository);
    await seedCompletedMultipart(repository, id, now - 2 * 60 * 60);
    await testEnv.DB.prepare(
      `CREATE TRIGGER fail_multipart_object_registration BEFORE INSERT ON docker_object_deletions
       WHEN NEW.object_key = 'docker/uploads/cleanup/window-atomic/window-atomic/data'
       BEGIN SELECT RAISE(ABORT, 'injected object registration failure'); END`,
    ).run();
    try {
      await runDocker(withoutCatchUp(), runDockerCleanup(now));
      await expect(
        testEnv.DB.prepare('SELECT r2_multipart_upload_id FROM docker_uploads WHERE id = ?')
          .bind(id)
          .first('r2_multipart_upload_id'),
      ).resolves.toEqual(expect.any(String));
      await expect(testEnv.BUCKET.head(key)).resolves.not.toBeNull();
    } finally {
      await testEnv.DB.prepare('DROP TRIGGER fail_multipart_object_registration').run();
    }

    await runDocker(withoutCatchUp(), runDockerCleanup(now + 60 * 60));
    await expect(
      testEnv.DB.prepare('SELECT r2_multipart_upload_id FROM docker_uploads WHERE id = ?')
        .bind(id)
        .first('r2_multipart_upload_id'),
    ).resolves.toBeNull();
    await expect(
      testEnv.DB.prepare('SELECT writer_done FROM docker_object_deletions WHERE object_key = ?')
        .bind(key)
        .first(),
    ).resolves.toEqual({ writer_done: 1 });
    await runDocker(testEnv, runDockerCleanup(now + 2 * 60 * 60));
    await expect(testEnv.BUCKET.head(key)).resolves.toBeNull();
  });

  it('aborts the multipart upload of ended sessions once and retries a failed abort later', async () => {
    const repository = 'cleanup/multipart';
    const key = (id: string) => `docker/uploads/${repository}/${id}/data`;
    const now = Math.floor(Date.now() / 1000);
    await seedRepository(repository);
    const uploads: Record<string, string> = {};
    await Promise.all(
      (['ended', 'active', 'recent'] as const).map(async (id) => {
        const upload = await testEnv.BUCKET.createMultipartUpload(key(id));
        await upload.uploadPart(1, 'part');
        uploads[id] = upload.uploadId;
      }),
    );

    uploads.unknown = 'not-a-multipart-upload';
    const rows: Array<[string, string, number]> = [
      ['ended', 'cancelled', now - 2 * 60 * 60],
      ['unknown', 'cancelled', now - 2 * 60 * 60],
      ['active', 'receiving', now - 2 * 60 * 60],
      ['recent', 'cancelled', now],
    ];
    await testEnv.DB.batch(
      rows.map(([id, status, updatedAt]) =>
        testEnv.DB.prepare(
          `
            INSERT INTO docker_uploads (id, repository_name, status, r2_key, r2_multipart_upload_id, expires_at, cleanup_generation, updated_at)
            VALUES (?, ?, ?, ?, ?, 4102444800, 1, ?)
          `,
        ).bind(`multipart-${id}`, repository, status, key(id), uploads[id], updatedAt),
      ),
    );

    const ids = () =>
      testEnv.DB.prepare(
        'SELECT id, r2_multipart_upload_id, updated_at FROM docker_uploads WHERE repository_name = ? ORDER BY id',
      )
        .bind(repository)
        .all<{ id: string; r2_multipart_upload_id: string | null; updated_at: number }>();

    const result = await runDocker(testEnv, runDockerCleanup(now + 30));
    expect(result.abortedMultipartUploads).toBe(1);
    await expect(
      testEnv.BUCKET.resumeMultipartUpload(key('ended'), uploads.ended ?? '').uploadPart(2, 'late'),
    ).rejects.toThrow(/./);
    // The active session and the one that ended within the grace keep their uploads.
    await expect(
      testEnv.BUCKET.resumeMultipartUpload(key('active'), uploads.active ?? '').uploadPart(
        2,
        'more',
      ),
    ).resolves.toMatchObject({ partNumber: 2 });
    await expect(
      testEnv.BUCKET.resumeMultipartUpload(key('recent'), uploads.recent ?? '').uploadPart(
        2,
        'more',
      ),
    ).resolves.toMatchObject({ partNumber: 2 });
    // R2 refused the unknown upload id: the session keeps it and moves to the back of the queue.
    await expect(ids()).resolves.toMatchObject({
      results: [
        { id: 'multipart-active', r2_multipart_upload_id: uploads.active },
        { id: 'multipart-ended', r2_multipart_upload_id: null },
        { id: 'multipart-recent', r2_multipart_upload_id: uploads.recent },
        { id: 'multipart-unknown', r2_multipart_upload_id: uploads.unknown, updated_at: now + 30 },
      ],
    });

    // One grace later the recent session is aborted as well; the ended one is not tried again.
    const later = await runDocker(testEnv, runDockerCleanup(now + 2 * 60 * 60));
    expect(later.abortedMultipartUploads).toBe(1);
    await expect(
      testEnv.BUCKET.resumeMultipartUpload(key('recent'), uploads.recent ?? '').uploadPart(
        3,
        'late',
      ),
    ).rejects.toThrow(/./);
  });

  it('never deletes a queued key outside the registry namespaces', async () => {
    // The bucket is shared with npm.
    const foreign = ['packages/x.tgz', 'dockerish/blobs/key', 'docker/other/key'];
    const own = 'docker/manifests/cleanup/namespaces/old.json';
    const allKeys = [...foreign, own];
    await Promise.all(allKeys.map((item) => testEnv.BUCKET.put(item, 'bytes')));
    await testEnv.DB.batch(
      allKeys.map((item) =>
        testEnv.DB.prepare(
          'INSERT INTO docker_object_deletions (object_key, writer_done, created_at) VALUES (?, 1, 0)',
        ).bind(item),
      ),
    );

    await runDocker(testEnv, runDockerCleanup(afterGrace()));

    await Promise.all(
      foreign.map((item) => expect(testEnv.BUCKET.head(item)).resolves.not.toBeNull()),
    );

    await expect(testEnv.BUCKET.head(own)).resolves.toBeNull();
    await expect(
      testEnv.DB.prepare(
        'SELECT object_key FROM docker_object_deletions WHERE object_key IN (?, ?, ?, ?)',
      )
        .bind(...foreign, own)
        .all(),
    ).resolves.toMatchObject({ results: [] });
  });

  it('queues the completed object of a multipart upload R2 reports as gone (10024) with the metadata clear', async () => {
    const repository = 'cleanup/multipart-gone';
    const id = 'multipart-gone';
    const key = `docker/uploads/${repository}/${id}/data`;
    const now = Math.floor(Date.now() / 1000);
    await seedRepository(repository);
    await seedCompletedMultipart(repository, id, now - 2 * 60 * 60);
    // Off generation zero: only the abort step can register this object.
    await testEnv.DB.prepare('UPDATE docker_uploads SET cleanup_generation = 1 WHERE id = ?')
      .bind(id)
      .run();
    const multipartId = () =>
      testEnv.DB.prepare('SELECT r2_multipart_upload_id FROM docker_uploads WHERE id = ?')
        .bind(id)
        .first('r2_multipart_upload_id');
    await testEnv.DB.prepare(
      `CREATE TRIGGER fail_gone_multipart_registration BEFORE INSERT ON docker_object_deletions
       WHEN NEW.object_key = 'docker/uploads/cleanup/multipart-gone/multipart-gone/data'
       BEGIN SELECT RAISE(ABORT, 'injected object registration failure'); END`,
    ).run();

    try {
      // The clear is in the batch that registers the object: when that fails, the id stays.
      await runDocker(withMissingMultipartUploads(testEnv), runDockerCleanup(now));
      await expect(multipartId()).resolves.toEqual(expect.any(String));
    } finally {
      await testEnv.DB.prepare('DROP TRIGGER fail_gone_multipart_registration').run();
    }

    await runDocker(withMissingMultipartUploads(testEnv), runDockerCleanup(now + 60 * 60));
    await expect(multipartId()).resolves.toBeNull();
    await expect(
      testEnv.DB.prepare('SELECT writer_done FROM docker_object_deletions WHERE object_key = ?')
        .bind(key)
        .first(),
    ).resolves.toEqual({ writer_done: 1 });
    // The queue's grace period still protects the completed object on this run.
    await expect(testEnv.BUCKET.head(key)).resolves.not.toBeNull();

    await runDocker(testEnv, runDockerCleanup(now + 3 * 60 * 60));
    await expect(testEnv.BUCKET.head(key)).resolves.toBeNull();
  });

  it('does not queue the key of an aborted session that is outside uploads, published or recorded by an active session', async () => {
    const repository = 'cleanup/abort-exclusions';
    const prefix = `docker/uploads/${repository}`;
    const now = Math.floor(Date.now() / 1000);
    await seedRepository(repository);
    const keys = {
      plain: `${prefix}/plain/data`,
      outside: `docker/blobs/${repository}/outside`,
      manifest: `${prefix}/manifest/data`,
      blob: `${prefix}/blob/data`,
      chunk: `${prefix}/chunk/data`,
    };
    await testEnv.DB.batch(
      Object.entries(keys).map(([name, key]) =>
        testEnv.DB.prepare(
          `
            INSERT INTO docker_uploads (id, repository_name, status, r2_key, r2_multipart_upload_id, expires_at, cleanup_generation, updated_at)
            VALUES (?, ?, 'committed', ?, 'gone', 4102444800, 1, ?)
          `,
        ).bind(`abort-exclusions-${name}`, repository, key, now - 2 * 60 * 60),
      ),
    );

    await testEnv.DB.prepare(
      `
        INSERT INTO docker_manifests (repository_name, digest, media_type, size, manifest_json, r2_key)
        VALUES (?, ?, 'application/vnd.oci.image.manifest.v1+json', 2, '{}', ?)
      `,
    )
      .bind(repository, `sha256:${'7'.repeat(64)}`, keys.manifest)
      .run();
    await testEnv.DB.prepare('INSERT INTO docker_blobs (digest, size, r2_key) VALUES (?, 5, ?)')
      .bind(`sha256:${'8'.repeat(64)}`, keys.blob)
      .run();
    // A legacy chunk list may hold any key; an active session's recorded chunk stays.
    await testEnv.DB.prepare(
      `
        INSERT INTO docker_uploads (id, repository_name, status, r2_key, r2_chunks_json, expires_at, cleanup_generation)
        VALUES ('abort-exclusions-owner', ?, 'receiving', ?, ?, 4102444800, 1)
      `,
    )
      .bind(
        repository,
        `${prefix}/owner/data`,
        JSON.stringify([{ key: keys.chunk, offset: 0, size: 1 }]),
      )
      .run();

    await runDocker(withMissingMultipartUploads(testEnv), runDockerCleanup(now));

    await expect(
      testEnv.DB.prepare(
        "SELECT COUNT(*) AS count FROM docker_uploads WHERE repository_name = ? AND r2_multipart_upload_id = 'gone'",
      )
        .bind(repository)
        .first('count'),
    ).resolves.toBe(0);
    await expect(queuedWriterDone(keys.plain)).resolves.toEqual({ writer_done: 1 });
    await expect(queuedWriterDone(keys.outside)).resolves.toBeNull();
    await expect(queuedWriterDone(keys.manifest)).resolves.toBeNull();
    await expect(queuedWriterDone(keys.blob)).resolves.toBeNull();
    await expect(queuedWriterDone(keys.chunk)).resolves.toBeNull();
  });
});

/**
 * Environment whose R2 binding answers every multipart abort with R2's `NoSuchUpload` error
 * (10024), as hosted R2 does for an upload that is gone.
 */
function withMissingMultipartUploads(env: Env): Env {
  const bucket = overrideR2(env.BUCKET, {
    resumeMultipartUpload: (key, uploadId) => {
      const upload = env.BUCKET.resumeMultipartUpload(key, uploadId);
      return {
        key: upload.key,
        uploadId: upload.uploadId,
        uploadPart: (partNumber, value, options) => upload.uploadPart(partNumber, value, options),
        complete: (parts) => upload.complete(parts),
        abort: () =>
          Promise.reject(
            new Error(
              'abortMultipartUpload: The specified multipart upload does not exist. (10024)',
            ),
          ),
      };
    },
  });
  return { ...env, BUCKET: bucket };
}

/**
 * Completes a legacy multipart body, then ends its session without registering cleanup.
 */
async function seedCompletedMultipart(
  repository: string,
  id: string,
  updatedAt: number,
): Promise<void> {
  const key = `docker/uploads/${repository}/${id}/data`;
  const upload = await testEnv.BUCKET.createMultipartUpload(key);
  const part = await upload.uploadPart(1, 'completed legacy body');
  await upload.complete([part]);
  await testEnv.DB.prepare(
    `
      INSERT INTO docker_uploads (id, repository_name, status, r2_key, r2_multipart_upload_id, r2_parts_json, expires_at, updated_at)
      VALUES (?, ?, 'committed', ?, ?, ?, 4102444800, ?)
    `,
  )
    .bind(id, repository, key, upload.uploadId, JSON.stringify([part]), updatedAt)
    .run();
}

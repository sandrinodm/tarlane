import { beforeAll, describe, expect, it } from 'vitest';

import { beforeD1Statement, countD1Statements, spyOnD1Binds } from '../../test/d1-spy.ts';
import {
  applyDockerTestMigrations,
  seedDockerCredential,
  testEnv,
} from '../../test/docker-auth.ts';
import { overrideR2, spyOnR2, withUploadedDate } from '../../test/r2-spy.ts';
import { runDocker } from '../../test/run.ts';
import { MAX_OBJECT_WRITER_SECONDS } from '../objects/intents.ts';
import { dockerBlobKey } from '../objects/keys.ts';
import { runDockerCleanup } from './index.ts';
import { CLEANUP_BATCH_SIZE } from './uploads.ts';

/**
 * Inserts a push-attempt fixture row into `cleanup/ledger`.
 */
function insertLedgerAttempt(id: string, status: string, startedAt: number) {
  return testEnv.DB.prepare(
    'INSERT INTO docker_push_attempts (id, repository_name, reference, status, started_at) VALUES (?, ?, ?, ?, ?)',
  )
    .bind(id, 'cleanup/ledger', 'v1', status, startedAt)
    .run();
}

/**
 * Builds a deterministic sha256 digest padded with `pad`.
 */
function paddedDigest(index: number, pad: string): string {
  return `sha256:${String(index).padStart(64, pad)}`;
}

/**
 * Builds the manifest key for the high-candidate manifest purge fixture.
 */
function manyManifestKeyAt(index: number): string {
  return `docker/manifests/cleanup/many-manifests/${paddedDigest(index, 'a')}.json`;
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

/**
 * Seeds `count` ended sessions that still owe the deletion of one chunk object each.
 */
async function seedPendingUploads(repository: string, count: number, updatedAt = 1) {
  await seedRepository(repository);
  const keyAt = (index: number) => `docker/uploads/${repository}/${index}/data`;
  const starts = Array.from({ length: Math.ceil(count / 50) }, (_, chunk) => chunk * 50);
  await runSequentially(starts, async (start) => {
    const indexes = Array.from(
      { length: Math.min(50, count - start) },
      (_item, offset) => start + offset,
    );
    await testEnv.DB.batch(
      indexes.map((index) =>
        testEnv.DB.prepare(
          `
            INSERT INTO docker_uploads (id, repository_name, status, r2_key, expires_at, cleanup_pending, updated_at)
            VALUES (?, ?, 'cancelled', ?, 1, 1, ?)
          `,
        ).bind(`${repository}-${index}`, repository, keyAt(index), updatedAt + index),
      ),
    );
    await Promise.all(
      indexes.map((index) => testEnv.BUCKET.put(`${keyAt(index)}.chunks/1-0-x`, 'c')),
    );
  });

  return keyAt;
}

/**
 * Starts a sweep row over the way a marker retirement does (claim cleared, new due time, a fresh
 * generation from the allocator), in one batch.
 */
async function resetSweepRow(objectKey: string, createdAt: number) {
  await testEnv.DB.batch([
    testEnv.DB.prepare(`
      INSERT INTO docker_object_reconciliation (id, sweep_generation) VALUES (1, 1)
      ON CONFLICT(id) DO UPDATE SET sweep_generation = sweep_generation + 1
    `),
    testEnv.DB.prepare(`
      UPDATE docker_object_deletions SET claimed_at = NULL, created_at = ?,
        sweep_generation = (SELECT sweep_generation FROM docker_object_reconciliation WHERE id = 1)
      WHERE object_key = ?
    `).bind(createdAt, objectKey),
  ]);
}

describe('Docker cleanup', () => {
  beforeAll(applyDockerTestMigrations);

  it('cancels expired uploads and deletes their temporary chunks', async () => {
    await seedRepository('cleanup/uploads');
    await testEnv.BUCKET.put('docker/uploads/cleanup/uploads/expired/data.chunks/1-0', 'chunk');
    await testEnv.DB.prepare(
      `
        INSERT INTO docker_uploads (id, repository_name, status, r2_key, r2_chunks_json, expires_at)
        VALUES ('expired-upload', 'cleanup/uploads', 'receiving', 'docker/uploads/cleanup/uploads/expired/data', ?, 1)
      `,
    )
      .bind(
        JSON.stringify([
          { key: 'docker/uploads/cleanup/uploads/expired/data.chunks/1-0', offset: 0, size: 5 },
        ]),
      )
      .run();

    const result = await runDocker(testEnv, runDockerCleanup());
    expect(result.expiredUploads).toBeGreaterThanOrEqual(1);
    await expect(
      testEnv.BUCKET.get('docker/uploads/cleanup/uploads/expired/data.chunks/1-0'),
    ).resolves.toBeNull();
    await expect(
      testEnv.DB.prepare("SELECT status FROM docker_uploads WHERE id = 'expired-upload'").first(),
    ).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('prunes failed push attempts older than 30 days and keeps everything else', async () => {
    await seedRepository('cleanup/ledger');
    const now = Math.floor(Date.now() / 1000);
    const day = 24 * 60 * 60;
    await insertLedgerAttempt('ledger-old-failed', 'failed', now - 31 * day);
    await insertLedgerAttempt('ledger-recent-failed', 'failed', now - 29 * day);
    await insertLedgerAttempt('ledger-old-active', 'manifest_active', now - 31 * day);

    const result = await runDocker(testEnv, runDockerCleanup(now));
    expect(result.failedPushAttempts).toBeGreaterThanOrEqual(1);
    const rows = await testEnv.DB.prepare(
      "SELECT id FROM docker_push_attempts WHERE repository_name = 'cleanup/ledger' ORDER BY id",
    ).all<{ id: string }>();
    expect(rows.results.map((row) => row.id)).toEqual([
      'ledger-old-active',
      'ledger-recent-failed',
    ]);
  });

  it('recent manifest deletion retains older layer link during grace', async () => {
    await seedRepository('cleanup/grace');
    const referenced = `sha256:${'1'.repeat(64)}`;
    const orphan = `sha256:${'2'.repeat(64)}`;
    await seedLinkedBlob('cleanup/grace', referenced);
    await seedLinkedBlob('cleanup/grace', orphan);
    await testEnv.DB.prepare(
      `
        INSERT INTO docker_manifests (repository_name, digest, media_type, size, manifest_json, r2_key)
        VALUES ('cleanup/grace', ?, 'application/vnd.oci.image.manifest.v1+json', 2, '{}', 'docker/manifests/cleanup/grace/m.json')
      `,
    )
      .bind(`sha256:${'3'.repeat(64)}`)
      .run();
    await testEnv.DB.prepare(
      `
        INSERT INTO docker_manifest_descriptors
          (repository_name, manifest_digest, target_kind, target_digest, purpose, position)
        VALUES ('cleanup/grace', ?, 'blob', ?, 'layer', 0)
      `,
    )
      .bind(`sha256:${'3'.repeat(64)}`, referenced)
      .run();

    const now = Math.floor(Date.now() / 1000);
    const config = { ...testEnv, DOCKER_ENABLE_DELETE: 'true' };
    await testEnv.DB.prepare(
      "UPDATE docker_repository_blobs SET created_at=? WHERE repository_name='cleanup/grace'",
    )
      .bind(now - 172_800)
      .run();
    await testEnv.DB.prepare('UPDATE docker_blobs SET created_at=? WHERE digest=?')
      .bind(now - 172_800, referenced)
      .run();
    const status = async () => ({
      manifest: !!(await testEnv.DB.prepare(
        "SELECT 1 FROM docker_manifests WHERE repository_name='cleanup/grace'",
      ).first()),
      linked: !!(await testEnv.DB.prepare(
        "SELECT 1 FROM docker_repository_blobs WHERE repository_name='cleanup/grace' AND blob_digest=?",
      )
        .bind(referenced)
        .first()),
      blob: !!(await testEnv.DB.prepare('SELECT 1 FROM docker_blobs WHERE digest=?')
        .bind(referenced)
        .first()),
      object: !!(await testEnv.BUCKET.head(dockerBlobKey(referenced, 'seed'))),
    });
    await runDocker(config, runDockerCleanup(now));
    const before = await status();
    expect(before).toEqual({ manifest: true, linked: true, blob: true, object: true });
    await testEnv.DB.prepare(
      "UPDATE docker_manifests SET deleted_at=unixepoch() WHERE repository_name='cleanup/grace'",
    ).run();
    await runDocker(config, runDockerCleanup(now + 60));
    const after = await status();
    expect(after).toEqual(before);
    await runDocker(config, runDockerCleanup(now + 2 * 86_400));
    expect(await status()).toMatchObject({ manifest: false, linked: false, blob: false });
  });

  it('only garbage-collects unreferenced blobs when deletes are enabled', async () => {
    await seedRepository('cleanup/gc');
    const unrelated = paddedDigest(9, '4');
    await testEnv.DB.prepare('INSERT INTO docker_blobs (digest, size, r2_key) VALUES (?, 5, ?)')
      .bind(unrelated, dockerBlobKey(unrelated, 'seed'))
      .run();
    const referenced = `sha256:${'1'.repeat(64)}`;
    const orphan = `sha256:${'2'.repeat(64)}`;
    await seedLinkedBlob('cleanup/gc', referenced);
    await seedLinkedBlob('cleanup/gc', orphan);
    await testEnv.DB.prepare(
      `
        INSERT INTO docker_manifests (repository_name, digest, media_type, size, manifest_json, r2_key)
        VALUES ('cleanup/gc', ?, 'application/vnd.oci.image.manifest.v1+json', 2, '{}', 'docker/manifests/cleanup/gc/m.json')
      `,
    )
      .bind(`sha256:${'3'.repeat(64)}`)
      .run();
    await testEnv.DB.prepare(
      `
        INSERT INTO docker_manifest_descriptors
          (repository_name, manifest_digest, target_kind, target_digest, purpose, position)
        VALUES ('cleanup/gc', ?, 'blob', ?, 'layer', 0)
      `,
    )
      .bind(`sha256:${'3'.repeat(64)}`, referenced)
      .run();
    const later = Math.floor(Date.now() / 1000) + 2 * 24 * 60 * 60;
    const disabled = await runDocker(testEnv, runDockerCleanup(later));
    expect(disabled.deletedBlobs).toBe(0);
    await expect(testEnv.BUCKET.get(dockerBlobKey(orphan, 'seed'))).resolves.not.toBeNull();

    await runDocker({ ...testEnv, DOCKER_ENABLE_DELETE: 'true' }, runDockerCleanup(later));

    await expect(testEnv.BUCKET.get(dockerBlobKey(orphan, 'seed'))).resolves.toBeNull();
    await expect(
      testEnv.DB.prepare('SELECT digest FROM docker_blobs WHERE digest = ?').bind(orphan).first(),
    ).resolves.toBeNull();
    await expect(testEnv.BUCKET.get(dockerBlobKey(referenced, 'seed'))).resolves.not.toBeNull();
  });
});

/**
 * A run time past the grace period queued objects wait for, in Unix seconds.
 */
function afterGrace(): number {
  return Math.floor(Date.now() / 1000) + 2 * 60 * 60;
}

async function seedRepository(name: string) {
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
  )
    .bind(name, name)
    .run();
}

async function seedLinkedBlob(repository: string, digest: string) {
  await testEnv.BUCKET.put(dockerBlobKey(digest, 'seed'), 'bytes');
  await testEnv.DB.prepare('INSERT INTO docker_blobs (digest, size, r2_key) VALUES (?, 5, ?)')
    .bind(digest, dockerBlobKey(digest, 'seed'))
    .run();
  await testEnv.DB.prepare(
    'INSERT INTO docker_repository_blobs (repository_name, blob_digest) VALUES (?, ?)',
  )
    .bind(repository, digest)
    .run();
}

describe('Docker cleanup with more candidates than D1 can bind', () => {
  beforeAll(applyDockerTestMigrations);

  it('purges every soft-deleted manifest and object above 200 candidates', async () => {
    await seedRepository('cleanup/many-manifests');
    const total = 230;
    await testEnv.DB.batch(
      Array.from({ length: total }, (_, index) =>
        testEnv.DB.prepare(
          `
            INSERT INTO docker_manifests (repository_name, digest, media_type, size, manifest_json, r2_key, deleted_at)
            VALUES ('cleanup/many-manifests', ?, 'application/vnd.oci.image.manifest.v1+json', 2, '{}', ?, 1)
          `,
        ).bind(paddedDigest(index, 'a'), manyManifestKeyAt(index)),
      ),
    );
    await Promise.all(
      Array.from({ length: total }, (_, index) =>
        testEnv.BUCKET.put(manyManifestKeyAt(index), '{}'),
      ),
    );
    const spy = spyOnD1Binds({ ...testEnv, DOCKER_ENABLE_DELETE: 'true' });

    await runSequentially([0, 1, 2, 3], async () => {
      await runDocker(spy.env, runDockerCleanup(afterGrace()));
    });

    const remaining = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS count FROM docker_manifests WHERE repository_name = 'cleanup/many-manifests'",
    ).first<{ count: number }>();
    expect(remaining?.count).toBe(0);
    await Promise.all(
      [0, 1, 99, 100, 199, 200, total - 1].map((index) =>
        expect(testEnv.BUCKET.get(manyManifestKeyAt(index))).resolves.toBeNull(),
      ),
    );

    expect(spy.bindCounts.length).toBeGreaterThan(0);
    expect(Math.max(...spy.bindCounts)).toBeLessThanOrEqual(99);
  });

  it('deletes every unlinked blob object above 200 candidates', async () => {
    const total = 230;
    await testEnv.DB.batch(
      Array.from({ length: total }, (_, index) =>
        testEnv.DB.prepare(
          'INSERT INTO docker_blobs (digest, size, r2_key, created_at) VALUES (?, 5, ?, 0)',
        ).bind(paddedDigest(index, 'b'), dockerBlobKey(paddedDigest(index, 'b'), 'many')),
      ),
    );
    await Promise.all(
      Array.from({ length: total }, (_, index) =>
        testEnv.BUCKET.put(dockerBlobKey(paddedDigest(index, 'b'), 'many'), 'bytes'),
      ),
    );
    // One blob is relinked by a repository and must be kept.
    await seedRepository('cleanup/many-blobs');
    await testEnv.DB.prepare(
      'INSERT INTO docker_repository_blobs (repository_name, blob_digest) VALUES (?, ?)',
    )
      .bind('cleanup/many-blobs', paddedDigest(5, 'b'))
      .run();
    const spy = spyOnD1Binds({ ...testEnv, DOCKER_ENABLE_DELETE: 'true' });

    await runSequentially([0, 1, 2, 3], async () => {
      await runDocker(spy.env, runDockerCleanup(afterGrace()));
    });

    await expect(
      testEnv.BUCKET.get(dockerBlobKey(paddedDigest(5, 'b'), 'many')),
    ).resolves.not.toBeNull();
    await Promise.all(
      [0, 99, 100, 199, 200, total - 1].map((index) =>
        expect(
          testEnv.BUCKET.get(dockerBlobKey(paddedDigest(index, 'b'), 'many')),
        ).resolves.toBeNull(),
      ),
    );

    const left = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS count FROM docker_blobs WHERE r2_key LIKE '%many'",
    ).first<{ count: number }>();
    expect(left?.count).toBe(1);
    expect(Math.max(...spy.bindCounts)).toBeLessThanOrEqual(99);
  });
});

describe('Docker cleanup object deletion', () => {
  beforeAll(applyDockerTestMigrations);

  it('deletes expired upload objects in bounded batches and resumes in the next run', async () => {
    await seedRepository('cleanup/budget');
    const prefix = 'docker/uploads/cleanup/budget/big/data';
    const total = 5500;
    // Chunks that were never recorded in the session row are found by listing the prefix.
    await Promise.all(
      Array.from({ length: total }, (_, index) =>
        testEnv.BUCKET.put(`${prefix}.chunks/${index + 1}-0-x`, 'c'),
      ),
    );
    await testEnv.DB.prepare(
      `
        INSERT INTO docker_uploads (id, repository_name, status, r2_key, expires_at)
        VALUES ('budget-upload', 'cleanup/budget', 'receiving', ?, 1)
      `,
    )
      .bind(prefix)
      .run();
    const spy = spyOnR2(testEnv);
    await runDocker(spy.env, runDockerCleanup());

    // One run deletes at most its object budget, in calls of at most 1,000 keys.
    expect(Math.max(...spy.deleteCalls)).toBeLessThanOrEqual(1000);
    expect(spy.deleteCalls.reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(5000);
    const afterFirst = await testEnv.BUCKET.list({ prefix: `${prefix}.chunks/`, limit: 1000 });
    expect(afterFirst.objects.length).toBeGreaterThan(0);
    await expect(
      testEnv.DB.prepare(
        "SELECT status, cleanup_pending FROM docker_uploads WHERE id = 'budget-upload'",
      ).first(),
    ).resolves.toEqual({ status: 'cancelled', cleanup_pending: 1 });

    await runDocker(testEnv, runDockerCleanup());

    await expect(testEnv.BUCKET.list({ prefix: `${prefix}.chunks/` })).resolves.toMatchObject({
      objects: [],
    });
    await expect(
      testEnv.DB.prepare(
        "SELECT cleanup_pending FROM docker_uploads WHERE id = 'budget-upload'",
      ).first(),
    ).resolves.toEqual({ cleanup_pending: 0 });
  }, 60_000);

  it('keeps the deletion queued when R2 fails and retries it on the next run', async () => {
    await seedRepository('cleanup/outbox');
    const digest = `sha256:${'7'.repeat(64)}`;
    const key = 'docker/manifests/cleanup/outbox/gone.json';
    await testEnv.BUCKET.put(key, '{}');
    await testEnv.DB.prepare(
      `
        INSERT INTO docker_manifests (repository_name, digest, media_type, size, manifest_json, r2_key, deleted_at)
        VALUES ('cleanup/outbox', ?, 'application/vnd.oci.image.manifest.v1+json', 2, '{}', ?, 1)
      `,
    )
      .bind(digest, key)
      .run();
    const failing = spyOnR2(
      { ...testEnv, DOCKER_ENABLE_DELETE: 'true' },
      {
        failDelete: (keys) => keys.includes(key),
      },
    );
    const first = await runDocker(failing.env, runDockerCleanup(afterGrace()));
    // The row is gone, the object is still there, and the key waits in the queue.
    expect(first.purgedManifests).toBeGreaterThanOrEqual(1);
    await expect(testEnv.BUCKET.get(key)).resolves.not.toBeNull();
    await expect(
      testEnv.DB.prepare('SELECT object_key FROM docker_object_deletions WHERE object_key = ?')
        .bind(key)
        .first(),
    ).resolves.toEqual({ object_key: key });

    // The failed key went to the back of the queue: due again one grace period later.
    await runDocker(testEnv, runDockerCleanup(afterGrace() + 2 * 60 * 60));
    await expect(testEnv.BUCKET.get(key)).resolves.toBeNull();
    // A trigger queued it after its row was published, so no put can still land:
    // one successful delete takes it off the queue.
    await expect(
      testEnv.DB.prepare('SELECT object_key FROM docker_object_deletions WHERE object_key = ?')
        .bind(key)
        .first(),
    ).resolves.toBeNull();
    await runDocker(
      testEnv,
      runDockerCleanup(afterGrace() + MAX_OBJECT_WRITER_SECONDS + 2 * 60 * 60),
    );

    await expect(testEnv.BUCKET.get(key)).resolves.toBeNull();
    await expect(
      testEnv.DB.prepare('SELECT object_key FROM docker_object_deletions WHERE object_key = ?')
        .bind(key)
        .first(),
    ).resolves.toBeNull();
  });
});

describe('Docker cleanup throughput and limits', () => {
  beforeAll(applyDockerTestMigrations);

  it('cleans up to 200 pending upload sessions in one run', async () => {
    await seedPendingUploads('cleanup/throughput', 250);

    const result = await runDocker(testEnv, runDockerCleanup());
    expect(result.cleanedUploads).toBe(200);
    await expect(
      testEnv.DB.prepare(
        "SELECT COUNT(*) AS count FROM docker_uploads WHERE repository_name = 'cleanup/throughput' AND cleanup_pending = 1",
      ).first(),
    ).resolves.toEqual({ count: 50 });
  });

  it('skips a session whose deletion keeps failing and cleans the ones after it', async () => {
    const keyAt = await seedPendingUploads('cleanup/stuck', 3, -100);
    // The oldest session's objects cannot be deleted.
    const failing = spyOnR2(testEnv, {
      failDelete: (keys) => keys.some((key) => key.startsWith(keyAt(0))),
    });
    await runDocker(failing.env, runDockerCleanup(5000));
    await runDocker(failing.env, runDockerCleanup(5001));

    const rows = await testEnv.DB.prepare(
      "SELECT id, cleanup_pending, updated_at FROM docker_uploads WHERE repository_name = 'cleanup/stuck' ORDER BY id",
    ).all<{ id: string; cleanup_pending: number; updated_at: number }>();
    expect(rows.results.map((row) => [row.id, row.cleanup_pending])).toEqual([
      ['cleanup/stuck-0', 1],
      ['cleanup/stuck-1', 0],
      ['cleanup/stuck-2', 0],
    ]);
    // Moved to the back of the queue, so it is retried after the others.
    expect(rows.results[0]?.updated_at).toBe(5001);
    await expect(testEnv.BUCKET.get(`${keyAt(0)}.chunks/1-0-x`)).resolves.not.toBeNull();
    await expect(testEnv.BUCKET.get(`${keyAt(2)}.chunks/1-0-x`)).resolves.toBeNull();
  });

  it('keeps a writer marker until its session is known to be terminal', async () => {
    const repository = 'cleanup/unknown-writer';
    const id = 'unknown-writer';
    const key = `docker/uploads/${repository}/${id}/data`;
    const marker = `${key}.writes/request`;
    await seedRepository(repository);
    // An overdue marker of a session that is still receiving stays, and so does its piece.
    await testEnv.DB.prepare(
      "INSERT INTO docker_uploads (id, repository_name, status, r2_key, expires_at) VALUES (?, ?, 'receiving', ?, ?)",
    )
      .bind(id, repository, key, Math.floor(Date.now() / 1000) + 86_400)
      .run();
    await testEnv.DB.prepare(
      'INSERT INTO docker_object_deletions (object_key, upload_id, created_at) VALUES (?, ?, 0)',
    )
      .bind(marker, id)
      .run();
    await testEnv.BUCKET.put(`${key}.chunks/late`, 'late');
    await runDocker(testEnv, runDockerCleanup(afterGrace()));
    await runDocker(testEnv, runDockerCleanup(afterGrace()));
    await expect(
      testEnv.DB.prepare('SELECT object_key FROM docker_object_deletions WHERE object_key = ?')
        .bind(marker)
        .first(),
    ).resolves.toEqual({ object_key: marker });
    await expect(testEnv.BUCKET.get(`${key}.chunks/late`)).resolves.not.toBeNull();
    // Once the session is terminal, retiring the marker sweeps the late piece.
    await testEnv.DB.prepare("UPDATE docker_uploads SET status = 'cancelled' WHERE id = ?")
      .bind(id)
      .run();
    await runDocker(testEnv, runDockerCleanup(afterGrace()));
    await runDocker(testEnv, runDockerCleanup(afterGrace()));
    await expect(
      testEnv.DB.prepare('SELECT object_key FROM docker_object_deletions WHERE object_key = ?')
        .bind(marker)
        .first(),
    ).resolves.toBeNull();
    await expect(testEnv.BUCKET.list({ prefix: `${key}.chunks/` })).resolves.toMatchObject({
      objects: [],
    });
  });

  it('keeps an ended session writer marker for the writer lifetime plus the grace', async () => {
    const repository = 'cleanup/marker-retention';
    const id = 'marker-retention';
    const key = `docker/uploads/${repository}/${id}/data`;
    const marker = `${key}.writes/request`;
    const now = Math.floor(Date.now() / 1000);
    await seedRepository(repository);
    await testEnv.DB.prepare(
      "INSERT INTO docker_uploads (id, repository_name, status, r2_key, expires_at) VALUES (?, ?, 'cancelled', ?, 1)",
    )
      .bind(id, repository, key)
      .run();
    // Queued six hours ago: still within the writer lifetime plus the grace.
    await testEnv.DB.prepare(
      'INSERT INTO docker_object_deletions (object_key, upload_id, created_at) VALUES (?, ?, ?)',
    )
      .bind(marker, id, now - 6 * 60 * 60)
      .run();
    const queued = () =>
      testEnv.DB.prepare('SELECT object_key FROM docker_object_deletions WHERE object_key = ?')
        .bind(marker)
        .first();

    await runDocker(testEnv, runDockerCleanup(now));
    await expect(queued()).resolves.toEqual({ object_key: marker });

    // Seven hours after it was queued, it flags the session for one more sweep.
    await runDocker(testEnv, runDockerCleanup(now + 60 * 60 + 1));
    await expect(queued()).resolves.toBeNull();
    await expect(
      testEnv.DB.prepare('SELECT cleanup_pending FROM docker_uploads WHERE id = ?')
        .bind(id)
        .first(),
    ).resolves.toEqual({ cleanup_pending: 1 });
  });

  it('sweeps the chunk prefix of a writer marker whose session row is gone', async () => {
    const repository = 'cleanup/orphaned-writer';
    const key = (id: string) => `docker/uploads/${repository}/${id}/data`;
    const marker = (id: string) => `${key(id)}.writes/request`;
    const queued = async (id: string) =>
      testEnv.DB.prepare('SELECT object_key FROM docker_object_deletions WHERE object_key = ?')
        .bind(marker(id))
        .first();
    const now = Math.floor(Date.now() / 1000);
    // No session row exists for either marker (its repository was deleted out of band).
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        'INSERT INTO docker_object_deletions (object_key, upload_id, created_at) VALUES (?, ?, ?), (?, ?, ?)',
      ).bind(marker('overdue'), 'orphan-overdue', 0, marker('recent'), 'orphan-recent', now),
    ]);
    await testEnv.BUCKET.put(`${key('overdue')}.chunks/1-0-x`, 'stray');
    await testEnv.BUCKET.put(`${key('recent')}.chunks/1-0-x`, 'stray');

    const result = await runDocker(testEnv, runDockerCleanup(afterGrace()));
    // Past the writer lifetime plus the grace, the prefix is emptied and the marker retired.
    expect(result.orphanedUploads).toBeGreaterThanOrEqual(1);
    await expect(
      testEnv.BUCKET.list({ prefix: `${key('overdue')}.chunks/` }),
    ).resolves.toMatchObject({
      objects: [],
    });
    await expect(queued('overdue')).resolves.toBeNull();
    // A marker that has not waited that long keeps its prefix: a writer may still be running.
    await expect(testEnv.BUCKET.get(`${key('recent')}.chunks/1-0-x`)).resolves.not.toBeNull();
    await expect(queued('recent')).resolves.toEqual({ object_key: marker('recent') });
  });

  for (const session of ['gone', 'ended'] as const) {
    it(`sweeps the chunk prefix of a ${session} session once more a writer lifetime plus a grace after its first sweep`, async () => {
      const repository = `cleanup/final-sweep-${session}`;
      const id = `final-sweep-${session}`;
      const key = `docker/uploads/${repository}/data`;
      const sweepRow = () =>
        testEnv.DB.prepare('SELECT claimed_at FROM docker_object_deletions WHERE object_key = ?')
          .bind(`${key}.sweep`)
          .first();
      const now = afterGrace();
      await seedRepository(repository);
      if (session === 'ended') {
        await testEnv.DB.prepare(
          "INSERT INTO docker_uploads (id, repository_name, status, r2_key, expires_at) VALUES (?, ?, 'cancelled', ?, 1)",
        )
          .bind(id, repository, key)
          .run();
      }

      await testEnv.DB.prepare(
        'INSERT INTO docker_object_deletions (object_key, upload_id, created_at) VALUES (?, ?, 0)',
      )
        .bind(`${key}.writes/request`, id)
        .run();
      await testEnv.BUCKET.put(`${key}.chunks/early`, 'early');

      // Retiring the marker sweeps the prefix (the session's flagged sweep, or the sweep row's
      // own).
      await runDocker(testEnv, runDockerCleanup(now));
      await runDocker(testEnv, runDockerCleanup(now + 1));
      await expect(testEnv.BUCKET.head(`${key}.chunks/early`)).resolves.toBeNull();
      await expect(sweepRow()).resolves.toMatchObject({ claimed_at: expect.any(Number) });

      // A chunk put whose body R2 had read before its writer's deadline lands after that sweep.
      await testEnv.BUCKET.put(`${key}.chunks/late`, 'late');
      await runDocker(testEnv, runDockerCleanup(now + 60 * 60 + 2));
      await expect(testEnv.BUCKET.head(`${key}.chunks/late`)).resolves.not.toBeNull();
      await runDocker(testEnv, runDockerCleanup(now + 1 + MAX_OBJECT_WRITER_SECONDS + 60 * 60));

      await expect(testEnv.BUCKET.list({ prefix: `${key}.chunks/` })).resolves.toMatchObject({
        objects: [],
      });
      await expect(sweepRow()).resolves.toBeNull();
    });
  }

  it('starts the sweeps over when a later marker of a session retires while its row waits for the final sweep', async () => {
    const repository = 'cleanup/final-sweep-rearm';
    const id = 'final-sweep-rearm';
    const key = `docker/uploads/${repository}/data`;
    const now = afterGrace();
    const lifetime = MAX_OBJECT_WRITER_SECONDS + 60 * 60;
    await seedRepository(repository);
    await testEnv.DB.prepare(
      "INSERT INTO docker_uploads (id, repository_name, status, r2_key, expires_at) VALUES (?, ?, 'cancelled', ?, 1)",
    )
      .bind(id, repository, key)
      .run();
    // An old marker, and one of a request that started a moment ago.
    await testEnv.DB.prepare(
      'INSERT INTO docker_object_deletions (object_key, upload_id, created_at) VALUES (?, ?, 0), (?, ?, ?)',
    )
      .bind(`${key}.writes/old`, id, `${key}.writes/recent`, id, now)
      .run();
    await runDocker(testEnv, runDockerCleanup(now));
    await runDocker(testEnv, runDockerCleanup(now + 1));
    // The recent marker retires when the first one's row is due for its final sweep;
    // its writer gets the full coverage again.
    await runDocker(testEnv, runDockerCleanup(now + 1 + lifetime));
    await runDocker(testEnv, runDockerCleanup(now + 2 + lifetime));
    // A put of the recent request lands after the flagged sweep that followed.
    await testEnv.BUCKET.put(`${key}.chunks/late`, 'late');
    await runDocker(testEnv, runDockerCleanup(now + 3 + lifetime));
    await expect(testEnv.BUCKET.head(`${key}.chunks/late`)).resolves.not.toBeNull();

    await runDocker(testEnv, runDockerCleanup(now + 2 + 2 * lifetime));

    await expect(testEnv.BUCKET.list({ prefix: `${key}.chunks/` })).resolves.toMatchObject({
      objects: [],
    });
    await expect(
      testEnv.DB.prepare('SELECT 1 FROM docker_object_deletions WHERE object_key LIKE ?')
        .bind(`${key}.%`)
        .first(),
    ).resolves.toBeNull();
  });

  it('keeps a sweep row that a marker retirement started over while its final sweep ran', async () => {
    const key = 'docker/uploads/cleanup/final-sweep-reset/data';
    const now = afterGrace();
    await testEnv.DB.prepare(
      'INSERT INTO docker_object_deletions (object_key, sweep_prefix, sweep_upload_id, claimed_at, created_at) VALUES (?, ?, ?, 1, 0)',
    )
      .bind(`${key}.sweep`, key, 'final-sweep-reset-gone')
      .run();
    // Another run retires a later marker of the session after this one listed the prefix.
    const racing = beforeD1Statement(
      testEnv,
      (query) => query.includes('AND (claimed_at IS NOT NULL OR substr(sweep_prefix'),
      async () => {
        await testEnv.DB.prepare(
          'UPDATE docker_object_deletions SET claimed_at = NULL, created_at = ? WHERE object_key = ?',
        )
          .bind(now, `${key}.sweep`)
          .run();
      },
    );
    await runDocker(racing, runDockerCleanup(now));

    await expect(
      testEnv.DB.prepare(
        'SELECT claimed_at, created_at FROM docker_object_deletions WHERE object_key = ?',
      )
        .bind(`${key}.sweep`)
        .first(),
    ).resolves.toEqual({ claimed_at: null, created_at: now });
  });

  it('fences a stale final sweep after reset and a renewed first sweep', async () => {
    const key = 'docker/uploads/cleanup/aba/data';
    const now = afterGrace();
    const allocator = await testEnv.DB.prepare(
      'SELECT sweep_generation FROM docker_object_reconciliation WHERE id = 1',
    ).first<{ sweep_generation: number }>();
    const generation = (allocator?.sweep_generation ?? 0) + 1;
    const lifetime = MAX_OBJECT_WRITER_SECONDS + 60 * 60;
    await testEnv.DB.prepare(
      'INSERT INTO docker_object_deletions (object_key, sweep_prefix, sweep_upload_id, claimed_at, created_at) VALUES (?, ?, ?, 1, 0)',
    )
      .bind(`${key}.sweep`, key, 'aba-gone')
      .run();
    const racing = beforeD1Statement(
      testEnv,
      (query) => query.includes('AND (claimed_at IS NOT NULL OR substr(sweep_prefix'),
      async () => {
        await testEnv.DB.prepare(
          'INSERT INTO docker_object_deletions (object_key, upload_id, created_at) VALUES (?, ?, 0)',
        )
          .bind(`${key}.writes/new`, 'aba-gone')
          .run();
        await runDocker(testEnv, runDockerCleanup(now + 1));
        await expect(
          testEnv.DB.prepare(
            'SELECT sweep_generation, claimed_at FROM docker_object_deletions WHERE object_key = ?',
          )
            .bind(`${key}.sweep`)
            .first(),
        ).resolves.toEqual({ sweep_generation: generation, claimed_at: now + 1 });
      },
    );
    await runDocker(racing, runDockerCleanup(now));
    await expect(
      testEnv.DB.prepare(
        'SELECT sweep_generation, claimed_at FROM docker_object_deletions WHERE object_key = ?',
      )
        .bind(`${key}.sweep`)
        .first(),
    ).resolves.toEqual({ sweep_generation: generation, claimed_at: now + 1 });
    await testEnv.BUCKET.put(`${key}.chunks/late`, 'late');
    await runDocker(testEnv, runDockerCleanup(now + lifetime + 2));
    await expect(testEnv.BUCKET.head(`${key}.chunks/late`)).resolves.toBeNull();
  });

  it('fences a stale final sweep after another run retires and recreates the prefix row', async () => {
    const key = 'docker/uploads/cleanup/recreated-generation/data';
    const now = afterGrace();
    const allocator = await testEnv.DB.prepare(
      'SELECT sweep_generation FROM docker_object_reconciliation WHERE id = 1',
    ).first<{ sweep_generation: number }>();
    const generation = (allocator?.sweep_generation ?? 0) + 1;
    const lifetime = MAX_OBJECT_WRITER_SECONDS + 60 * 60;
    await testEnv.DB.prepare(
      'INSERT INTO docker_object_deletions (object_key, sweep_prefix, sweep_upload_id, claimed_at, created_at) VALUES (?, ?, ?, 1, 0)',
    )
      .bind(`${key}.sweep`, key, 'recreated-gone')
      .run();
    const racing = beforeD1Statement(
      testEnv,
      (query) => query.includes('AND (claimed_at IS NOT NULL OR substr(sweep_prefix'),
      async () => {
        await runDocker(testEnv, runDockerCleanup(now));
        await expect(
          testEnv.DB.prepare('SELECT 1 FROM docker_object_deletions WHERE object_key = ?')
            .bind(`${key}.sweep`)
            .first(),
        ).resolves.toBeNull();
        await testEnv.DB.prepare(
          'INSERT INTO docker_object_deletions (object_key, upload_id, created_at) VALUES (?, ?, 0)',
        )
          .bind(`${key}.writes/new`, 'recreated-gone')
          .run();
        await runDocker(testEnv, runDockerCleanup(now + 1));
      },
    );
    await runDocker(racing, runDockerCleanup(now));
    await expect(
      testEnv.DB.prepare(
        'SELECT sweep_generation, claimed_at FROM docker_object_deletions WHERE object_key = ?',
      )
        .bind(`${key}.sweep`)
        .first(),
    ).resolves.toEqual({ sweep_generation: generation, claimed_at: now + 1 });
    await testEnv.BUCKET.put(`${key}.chunks/late`, 'late');
    await runDocker(testEnv, runDockerCleanup(now + lifetime + 2));
    await expect(testEnv.BUCKET.head(`${key}.chunks/late`)).resolves.toBeNull();
  });

  it('keeps a sweep row that a marker retirement started over while its first sweep ran', async () => {
    const key = 'docker/uploads/cleanup/first-sweep-reset/data';
    const now = afterGrace();
    await testEnv.DB.prepare(
      'INSERT INTO docker_object_deletions (object_key, sweep_prefix, sweep_upload_id, created_at) VALUES (?, ?, ?, 0)',
    )
      .bind(`${key}.sweep`, key, 'first-sweep-reset-gone')
      .run();
    // The run listed the prefix empty; a later marker retires before it records the first sweep.
    let raced = false;
    const racing = beforeD1Statement(
      testEnv,
      (query) => query.includes('AND (claimed_at IS NOT NULL OR substr(sweep_prefix'),
      async () => {
        raced = true;
        await resetSweepRow(`${key}.sweep`, now + 5);
      },
    );
    await runDocker(racing, runDockerCleanup(now));

    expect(raced).toBe(true);
    // The reset row still owes both sweeps from its own retirement on.
    await expect(
      testEnv.DB.prepare(
        'SELECT claimed_at, created_at FROM docker_object_deletions WHERE object_key = ?',
      )
        .bind(`${key}.sweep`)
        .first(),
    ).resolves.toEqual({ claimed_at: null, created_at: now + 5 });
  });

  it('keeps the due time of a sweep row that a marker retirement started over while its sweep failed', async () => {
    const key = 'docker/uploads/cleanup/failed-sweep-reset/data';
    const now = afterGrace();
    await testEnv.DB.prepare(
      'INSERT INTO docker_object_deletions (object_key, sweep_prefix, sweep_upload_id, claimed_at, created_at) VALUES (?, ?, ?, 1, 0)',
    )
      .bind(`${key}.sweep`, key, 'failed-sweep-reset-gone')
      .run();
    const bucket = overrideR2(testEnv.BUCKET, {
      list: (options) =>
        options?.prefix?.startsWith(key) === true
          ? Promise.reject(new Error('injected R2 list failure'))
          : testEnv.BUCKET.list(options),
    });
    let raced = false;
    const racing = beforeD1Statement(
      testEnv,
      (query) => query.includes('AND (claimed_at IS NOT NULL OR substr(sweep_prefix'),
      async () => {
        raced = true;
        await resetSweepRow(`${key}.sweep`, now + 5);
      },
    );
    await runDocker({ ...racing, BUCKET: bucket }, runDockerCleanup(now));

    expect(raced).toBe(true);
    // The failed final sweep's reschedule does not move the reset row's due time.
    await expect(
      testEnv.DB.prepare(
        'SELECT claimed_at, created_at FROM docker_object_deletions WHERE object_key = ?',
      )
        .bind(`${key}.sweep`)
        .first(),
    ).resolves.toEqual({ claimed_at: null, created_at: now + 5 });
  });

  it('retires 250 write markers of 60 ended sessions within two runs', async () => {
    const repository = 'cleanup/marker-throughput';
    const sessions = 60;
    const keyAt = (index: number) => `docker/uploads/${repository}/${index}/data`;
    await seedRepository(repository);
    await testEnv.DB.prepare(
      `
        INSERT INTO docker_uploads (id, repository_name, status, r2_key, expires_at)
        SELECT ? || value, ?, 'cancelled', ? || value || '/data', 1 FROM json_each(?)
      `,
    )
      .bind(
        `${repository}-`,
        repository,
        `docker/uploads/${repository}/`,
        JSON.stringify([...Array(sessions).keys()]),
      )
      .run();
    // 250 markers left by failed appends, spread over the sessions.
    await testEnv.DB.prepare(
      `
        INSERT INTO docker_object_deletions (object_key, upload_id, created_at)
        SELECT ? || (value % 60) || '/data.writes/' || value, ? || (value % 60), 0 FROM json_each(?)
      `,
    )
      .bind(
        `docker/uploads/${repository}/`,
        `${repository}-`,
        JSON.stringify([...Array(250).keys()]),
      )
      .run();
    await Promise.all(
      [...Array(sessions).keys()].map((index) =>
        testEnv.BUCKET.put(`${keyAt(index)}.chunks/late`, 'late'),
      ),
    );

    await runDocker(testEnv, runDockerCleanup(afterGrace()));
    await runDocker(testEnv, runDockerCleanup(afterGrace() + 1));

    // As fast as retiring the markers directly: flagged in one run, swept in the next.
    // Only the 60 sweep rows waiting for their final sweep are left.
    await expect(
      testEnv.DB.prepare(
        "SELECT COUNT(*) AS count, COUNT(claimed_at) AS swept FROM docker_object_deletions WHERE object_key LIKE 'docker/uploads/cleanup/marker-throughput/%'",
      ).first(),
    ).resolves.toEqual({ count: sessions, swept: sessions });
    await expect(
      testEnv.BUCKET.list({ prefix: `docker/uploads/${repository}/` }),
    ).resolves.toMatchObject({
      objects: [],
    });
    await expect(
      testEnv.DB.prepare(
        'SELECT COUNT(*) AS count FROM docker_uploads WHERE repository_name = ? AND cleanup_pending = 1',
      )
        .bind(repository)
        .first(),
    ).resolves.toEqual({ count: 0 });
    // The final sweeps, a writer lifetime plus one grace later, retire them.
    await runDocker(
      testEnv,
      runDockerCleanup(afterGrace() + MAX_OBJECT_WRITER_SECONDS + 60 * 60 + 1),
    );
    await expect(
      testEnv.DB.prepare(
        "SELECT COUNT(*) AS count FROM docker_object_deletions WHERE object_key LIKE 'docker/uploads/cleanup/marker-throughput/%'",
      ).first(),
    ).resolves.toEqual({ count: 0 });
  }, 60_000);

  it('sweeps the prefixes of 200 sessions whose rows are gone in one run', async () => {
    const repository = 'cleanup/orphan-throughput';
    const keyAt = (index: number) => `docker/uploads/${repository}/${index}/data`;
    // Markers of 210 sessions whose rows cascaded away with their repository.
    await testEnv.DB.prepare(
      `
        INSERT INTO docker_object_deletions (object_key, upload_id, created_at)
        SELECT ? || value || '/data.writes/x', 'orphan-throughput-' || value, 0 FROM json_each(?)
      `,
    )
      .bind(`docker/uploads/${repository}/`, JSON.stringify([...Array(210).keys()]))
      .run();
    await runSequentially([0, 50, 100, 150, 200], async (start) => {
      await Promise.all(
        [...Array(Math.min(50, 210 - start)).keys()].map((offset) =>
          testEnv.BUCKET.put(`${keyAt(start + offset)}.chunks/1-0-x`, 'stray'),
        ),
      );
    });

    let r2Calls = 0;
    const bucket = overrideR2(testEnv.BUCKET, {
      onCall: () => {
        r2Calls += 1;
      },
    });
    const result = await runDocker({ ...testEnv, BUCKET: bucket }, runDockerCleanup(afterGrace()));
    expect(result.orphanedUploads).toBe(200);
    const left = await testEnv.BUCKET.list({ prefix: `docker/uploads/${repository}/` });
    expect(left.objects).toHaveLength(10);
    // 10 sweeps are still to do; the 200 swept rows wait for their final sweep.
    await expect(
      testEnv.DB.prepare(
        "SELECT COUNT(*) AS count FROM docker_object_deletions WHERE object_key LIKE 'docker/uploads/cleanup/orphan-throughput/%' AND claimed_at IS NULL",
      ).first(),
    ).resolves.toEqual({ count: 10 });
    // Per prefix: a list, a delete and the confirming list; session keys go out together.
    expect(r2Calls).toBeLessThanOrEqual(3 * 200 + 2);
    // The next run takes the rest.
    await runDocker(testEnv, runDockerCleanup(afterGrace()));
    await expect(
      testEnv.BUCKET.list({ prefix: `docker/uploads/${repository}/` }),
    ).resolves.toMatchObject({
      objects: [],
    });
  }, 60_000);

  it('stays far below the D1 query limit per invocation in a full run', async () => {
    const later = afterGrace();
    await seedRepository('cleanup/full');
    await runSequentially([0, 50, 100, 150, 200], async (start) => {
      const indexes = Array.from(
        { length: Math.min(50, 230 - start) },
        (_item, offset) => start + offset,
      );
      await testEnv.DB.batch(
        indexes.flatMap((index) => [
          testEnv.DB.prepare(
            `
              INSERT INTO docker_manifests (repository_name, digest, media_type, size, manifest_json, r2_key, deleted_at)
              VALUES ('cleanup/full', ?, 'application/vnd.oci.image.manifest.v1+json', 2, '{}', ?, 1)
            `,
          ).bind(paddedDigest(index, 'c'), `docker/manifests/cleanup/full/${index}.json`),
          testEnv.DB.prepare(
            'INSERT INTO docker_blobs (digest, size, r2_key, created_at) VALUES (?, 5, ?, 0)',
          ).bind(paddedDigest(index, 'd'), dockerBlobKey(paddedDigest(index, 'd'), 'full')),
          testEnv.DB.prepare(
            `
              INSERT INTO docker_uploads (id, repository_name, status, r2_key, expires_at)
              VALUES (?, 'cleanup/full', 'receiving', ?, 1)
            `,
          ).bind(`full-expired-${index}`, `docker/uploads/cleanup/full/expired-${index}/data`),
        ]),
      );
    });

    await seedPendingUploads('cleanup/full-pending', 250);
    // Legacy sessions that ended holding an R2 multipart upload: more than one run aborts.
    const multipartUploads = await Promise.all(
      Array.from({ length: 50 }, async (_item, index) => {
        const key = `docker/uploads/cleanup/full/multipart-${index}/data`;
        const upload = await testEnv.BUCKET.createMultipartUpload(key);
        return { index, key, uploadId: upload.uploadId };
      }),
    );
    await testEnv.DB.batch(
      multipartUploads.map(({ index, key, uploadId }) =>
        testEnv.DB.prepare(
          `
            INSERT INTO docker_uploads (id, repository_name, status, r2_key, r2_multipart_upload_id, expires_at, cleanup_generation, updated_at)
            VALUES (?, 'cleanup/full', 'cancelled', ?, ?, 4102444800, 1, 0)
          `,
        ).bind(`full-multipart-${index}`, key, uploadId),
      ),
    );

    await testEnv.DB.batch(
      Array.from({ length: 12 }, (_chunkItem, chunk) =>
        testEnv.DB.prepare(
          `
            INSERT INTO docker_object_deletions (object_key, created_at)
            SELECT 'docker/manifests/cleanup/full/queued-' || ? || '-' || value, 0 FROM json_each(?)
          `,
        ).bind(chunk, JSON.stringify(Array.from({ length: 100 }, (_elem, index) => index))),
      ),
    );
    // Upload write markers left behind: 250 of ended sessions and 230 of sessions this run expires.
    await testEnv.DB.prepare(
      `
        INSERT INTO docker_object_deletions (object_key, upload_id, created_at)
        SELECT 'docker/uploads/cleanup/full-pending/' || value || '/data.writes/x', 'cleanup/full-pending-' || value, 0
        FROM json_each(?)
        UNION ALL
        SELECT 'docker/uploads/cleanup/full/expired-' || value || '/data.writes/x', 'full-expired-' || value, 0
        FROM json_each(?)
      `,
    )
      .bind(
        JSON.stringify(Array.from({ length: 250 }, (_item, index) => index)),
        JSON.stringify(Array.from({ length: 230 }, (_item, index) => index)),
      )
      .run();
    // A full reconciliation page: 1,000 old orphans sorting before every other
    // Docker key, listed from the start of a new pass.
    const reconciliationKeys = Array.from(
      { length: 1000 },
      (_item, index) => `docker/blobs/000-reconciliation-orphan-${String(index).padStart(4, '0')}`,
    );
    await runSequentially(
      Array.from({ length: 10 }, (_item, chunk) => chunk * 100),
      async (index) => {
        await Promise.all(
          reconciliationKeys
            .slice(index, index + 100)
            .map((key) => testEnv.BUCKET.put(key, 'old orphan')),
        );
      },
    );

    await testEnv.DB.prepare(`UPDATE docker_object_reconciliation SET cursor = ''`).run();
    const counted = countD1Statements({ ...testEnv, DOCKER_ENABLE_DELETE: 'true' });
    const binds = spyOnD1Binds(counted.env);
    let r2Calls = 0;
    const bucket = overrideR2(testEnv.BUCKET, {
      onCall: () => {
        r2Calls += 1;
      },
      list: async (options) => {
        const page = await testEnv.BUCKET.list(options);
        return {
          ...page,
          objects: page.objects.map((object) =>
            reconciliationKeys.includes(object.key)
              ? withUploadedDate(object, new Date(0))
              : object,
          ),
        };
      },
    });
    const result = await runDocker({ ...binds.env, BUCKET: bucket }, runDockerCleanup(later));

    await expect(
      testEnv.BUCKET.list({ prefix: 'docker/blobs/000-reconciliation-orphan-' }),
    ).resolves.toMatchObject({
      objects: [],
    });
    // Every step did a full batch of work.
    expect(result).toMatchObject({
      expiredUploads: 200,
      purgedManifests: 200,
      deletedBlobs: 200,
      cleanedUploads: 200,
      reconciledObjects: 1000,
      abortedMultipartUploads: 40,
    });
    expect(result.deletedObjects).toBeGreaterThanOrEqual(1200);
    // Every due marker of an ended session flagged it and left the queue; the 30
    // sessions the expiry batch (200) did not reach are still active and keep theirs.
    await expect(
      testEnv.DB.prepare(
        `
          SELECT COUNT(*) AS count, SUM(u.status = 'receiving') AS active
          FROM docker_object_deletions d JOIN docker_uploads u ON u.id = d.upload_id
          WHERE d.upload_id LIKE 'cleanup/full-pending-%' OR d.upload_id LIKE 'full-expired-%'
        `,
      ).first(),
    ).resolves.toEqual({ count: 30, active: 30 });
    // D1 allows 1,000 queries per invocation (50 on the Free plan); a full run uses a few dozen.
    expect(counted.statements()).toBeLessThanOrEqual(50);
    expect(Math.max(...binds.bindCounts)).toBeLessThanOrEqual(100);
    // Workers allow 1,000 subrequests per invocation; R2 calls stay well below.
    expect(r2Calls).toBeLessThanOrEqual(450);
  }, 120_000);

  it('rotates partial-listing pending uploads and sweep rows so they cannot starve cleanup', async () => {
    await seedRepository('cleanup/rotate');
    const stuckPrefix = 'docker/uploads/rotate-stuck/data';
    const healthyPrefix = 'docker/uploads/rotate-healthy/data';
    await testEnv.BUCKET.put(`${healthyPrefix}.chunks/1-0`, 'ok');

    await testEnv.DB.batch([
      testEnv.DB.prepare(
        `
          INSERT INTO docker_uploads (id, repository_name, status, r2_key, expires_at, cleanup_pending, updated_at)
          VALUES ('rotate-stuck', 'cleanup/rotate', 'cancelled', ?, 1, 1, 100)
        `,
      ).bind(stuckPrefix),
      testEnv.DB.prepare(
        `
          INSERT INTO docker_uploads (id, repository_name, status, r2_key, expires_at, cleanup_pending, updated_at)
          VALUES ('rotate-healthy', 'cleanup/rotate', 'cancelled', ?, 1, 1, 200)
        `,
      ).bind(healthyPrefix),
    ]);

    // Simulate a prefix whose listing always truncates and exhausts the run budget without deleting.
    await testEnv.BUCKET.put(`${stuckPrefix}.chunks/protected-0`, 'p');
    const stuckSample = (await testEnv.BUCKET.list({ prefix: `${stuckPrefix}.chunks/`, limit: 1 }))
      .objects[0];
    expect(stuckSample).toBeDefined();
    let listCount = 0;
    const partialListBucket = overrideR2(testEnv.BUCKET, {
      list: async (options) => {
        if (options?.prefix === `${stuckPrefix}.chunks/` && stuckSample !== undefined) {
          listCount += 1;
          const limit = options.limit ?? 999;
          return {
            objects: Array.from({ length: limit }, () => stuckSample),
            truncated: true,
            cursor: `cursor-${listCount}`,
            delimitedPrefixes: [],
          };
        }

        return testEnv.BUCKET.list(options);
      },
    });
    // Run 1 hits rotate-stuck first (updated_at=100), exhausts budget (complete=false), and bumps its updated_at to now (500).
    await runDocker({ ...testEnv, BUCKET: partialListBucket }, runDockerCleanup(500));
    await expect(
      testEnv.DB.prepare('SELECT updated_at, cleanup_pending FROM docker_uploads WHERE id = ?')
        .bind('rotate-stuck')
        .first(),
    ).resolves.toEqual({ updated_at: 500, cleanup_pending: 1 });

    // Run 2 selects rotate-healthy first (updated_at=200 < 500) and cleans it cleanly!
    await runDocker({ ...testEnv, BUCKET: partialListBucket }, runDockerCleanup(600));
    await expect(
      testEnv.DB.prepare('SELECT cleanup_pending FROM docker_uploads WHERE id = ?')
        .bind('rotate-healthy')
        .first(),
    ).resolves.toEqual({ cleanup_pending: 0 });
    await expect(testEnv.BUCKET.get(`${healthyPrefix}.chunks/1-0`)).resolves.toBeNull();

    // Same rotation guarantee for sweepWritePrefixes when a sweep prefix exhausts budget.
    const stuckSweep = 'docker/uploads/rotate-sweep-aaa-stuck/data';
    const healthySweep = 'docker/uploads/rotate-sweep-zzz-healthy/data';
    await testEnv.BUCKET.put(`${healthySweep}.chunks/1-0`, 'orphan');
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        `
          INSERT INTO docker_object_deletions (object_key, sweep_prefix, sweep_upload_id, claimed_at, created_at)
          VALUES (?, ?, 'gone-stuck', 1, 100)
        `,
      ).bind(`${stuckSweep}.sweep`, stuckSweep),
      testEnv.DB.prepare(
        `
          INSERT INTO docker_object_deletions (object_key, sweep_prefix, sweep_upload_id, claimed_at, created_at)
          VALUES (?, ?, 'gone-healthy', 1, 200)
        `,
      ).bind(`${healthySweep}.sweep`, healthySweep),
    ]);
    // Clear rotate-stuck so pendingUploads doesn't consume budget before sweepWritePrefixes runs.
    await testEnv.DB.prepare(
      "UPDATE docker_uploads SET cleanup_pending = 0 WHERE id = 'rotate-stuck'",
    ).run();

    await testEnv.BUCKET.put(`${stuckSweep}.chunks/protected-0`, 'p');
    const sweepSample = (await testEnv.BUCKET.list({ prefix: `${stuckSweep}.chunks/`, limit: 1 }))
      .objects[0];
    expect(sweepSample).toBeDefined();
    const partialSweepBucket = overrideR2(testEnv.BUCKET, {
      list: async (options) => {
        if (options?.prefix === `${stuckSweep}.chunks/` && sweepSample !== undefined) {
          const limit = options.limit ?? 999;
          return {
            objects: Array.from({ length: limit }, () => sweepSample),
            truncated: true,
            cursor: 'next',
            delimitedPrefixes: [],
          };
        }

        return testEnv.BUCKET.list(options);
      },
    });
    // Run 1: stuckSweep (created_at=100) exhausts budget and rotates to created_at=700.
    await runDocker({ ...testEnv, BUCKET: partialSweepBucket }, runDockerCleanup(700));
    await expect(
      testEnv.DB.prepare('SELECT created_at FROM docker_object_deletions WHERE object_key = ?')
        .bind(`${stuckSweep}.sweep`)
        .first(),
    ).resolves.toEqual({ created_at: 700 });

    // Run 2: healthySweep (created_at=200 < 700) runs first and deletes its orphan chunk while
    // stuckSweep rotates again to 800 (healthySweep keeps created_at=200 for its confirmation pass).
    await runDocker({ ...testEnv, BUCKET: partialSweepBucket }, runDockerCleanup(800));
    await expect(testEnv.BUCKET.get(`${healthySweep}.chunks/1-0`)).resolves.toBeNull();
    await expect(
      testEnv.DB.prepare('SELECT created_at FROM docker_object_deletions WHERE object_key = ?')
        .bind(`${stuckSweep}.sweep`)
        .first(),
    ).resolves.toEqual({ created_at: 800 });

    // Run 3: healthySweep (created_at=200 < 800) runs first, confirms empty, and retires.
    await runDocker({ ...testEnv, BUCKET: partialSweepBucket }, runDockerCleanup(900));
    await expect(
      testEnv.DB.prepare('SELECT object_key FROM docker_object_deletions WHERE object_key = ?')
        .bind(`${healthySweep}.sweep`)
        .first(),
    ).resolves.toBeNull();
  });

  it('bounds cleanupBearerSessions deletes to CLEANUP_BATCH_SIZE per run', async () => {
    const credential = await seedDockerCredential('cleanup-bearer-batch');
    const total = CLEANUP_BATCH_SIZE + 15;
    await testEnv.DB.prepare(
      `
        WITH RECURSIVE seq(i) AS (
          SELECT 1
          UNION ALL
          SELECT i + 1 FROM seq WHERE i < ?
        )
        INSERT INTO docker_bearer_sessions (
          id, credential_id, token_prefix, token_hash, token_mask, access_json, expires_at
        )
        SELECT
          'batch-bearer-' || i,
          ?,
          'dbr_batch_' || printf('%06d', i),
          'hash_batch_' || i,
          'dbr_****',
          '[]',
          1
        FROM seq
      `,
    )
      .bind(total, credential.id)
      .run();

    const now = 2_000_000_000;
    const first = await runDocker(testEnv, runDockerCleanup(now));
    expect(first.bearerSessions).toBe(CLEANUP_BATCH_SIZE);
    const second = await runDocker(testEnv, runDockerCleanup(now));
    expect(second.bearerSessions).toBe(15);
  });

  it('prioritizes expired chunk-holding uploads ahead of expired empty uploads', async () => {
    await seedRepository('cleanup/prioritize-chunks');
    const chunkKey = 'docker/uploads/prioritize-has-chunks/data';
    const chunkObjectKey = `${chunkKey}.chunks/1-0-chunk`;
    await testEnv.BUCKET.put(chunkObjectKey, 'important-bytes');
    await testEnv.DB.prepare(
      `
        WITH RECURSIVE seq(i) AS (
          SELECT 1
          UNION ALL
          SELECT i + 1 FROM seq WHERE i < ?
        )
        INSERT INTO docker_uploads (id, repository_name, status, r2_key, expires_at)
        SELECT
          'empty-expired-' || i,
          'cleanup/prioritize-chunks',
          'started',
          'docker/uploads/empty-expired-' || i || '/data',
          10
        FROM seq
      `,
    )
      .bind(CLEANUP_BATCH_SIZE + 50)
      .run();
    await testEnv.DB.prepare(
      `
        INSERT INTO docker_uploads (id, repository_name, status, r2_key, r2_chunks_json, byte_offset, expires_at)
        VALUES ('prioritize-has-chunks', 'cleanup/prioritize-chunks', 'receiving', ?, ?, 15, 20)
      `,
    )
      .bind(chunkKey, JSON.stringify([{ key: chunkObjectKey, offset: 0, size: 15 }]))
      .run();

    await runDocker(testEnv, runDockerCleanup(1000));

    await expect(
      testEnv.DB.prepare('SELECT status, cleanup_pending FROM docker_uploads WHERE id = ?')
        .bind('prioritize-has-chunks')
        .first(),
    ).resolves.toEqual({ status: 'cancelled', cleanup_pending: 0 });
    await expect(testEnv.BUCKET.get(chunkObjectKey)).resolves.toBeNull();
  });
});

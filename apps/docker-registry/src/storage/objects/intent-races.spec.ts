import { parseManifestPayload } from '@tarlane/oci';
import { Effect } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';

import type { Env } from '../../env.ts';

import {
  afterD1Statement,
  beforeD1Statement,
  overrideD1,
  wrapD1Statement,
} from '../../test/d1-spy.ts';
import { applyDockerTestMigrations, testEnv } from '../../test/docker-auth.ts';
import { overrideR2 } from '../../test/r2-spy.ts';
import { runDocker, runDockerFailure } from '../../test/run.ts';
import { runDockerCleanup } from '../cleanup/index.ts';
import { ManifestStore } from '../manifests/index.ts';
import { BlobStore, digestBytes, recordBlob } from './blobs.ts';
import { MAX_OBJECT_WRITER_SECONDS } from './intents.ts';

const encoder = new TextEncoder();
const RETIRE_AFTER_SECONDS = 8 * 60 * 60;
const MANIFEST_TYPE = 'application/vnd.oci.image.index.v1+json';

/**
 * A body stream that delivers `bytes` in one chunk.
 */
function bodyOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/**
 * Commits `bytes` as a blob of `repository` through the real store.
 */
function commitBlob(repository: string, digest: string, bytes: Uint8Array) {
  return BlobStore.use((store) =>
    store.commit(repository, digest, bodyOf(bytes), bytes.length, null),
  );
}

/**
 * Stores a valid empty OCI index as a manifest of `repository`.
 */
function putIndex(repository: string, bytes: Uint8Array, digest: string) {
  return ManifestStore.use((store) =>
    store.put({
      repository,
      reference: 'latest',
      digest,
      bytes,
      manifest: parseManifestPayload(MANIFEST_TYPE, bytes),
      tags: ['latest'],
      credentialId: null,
      userAgent: null,
    }),
  );
}

/**
 * Bytes of a valid empty OCI index unique to `label`.
 */
function indexBytes(label: string): Uint8Array {
  return encoder.encode(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: MANIFEST_TYPE,
      manifests: [],
      annotations: { label },
    }),
  );
}

/**
 * Matches the flag-transfer update run when retiring upload write markers.
 */
function matchesFlagTransfer(query: string): boolean {
  return query.includes('SET cleanup_pending = 1, cleanup_generation');
}

/**
 * Matches a manifest or blob publication guard insert.
 */
function isPublicationGuard(query: string): boolean {
  return query.includes('INSERT INTO docker_object_publication_guards');
}

/**
 * State tracked by {@link commitAfterLostReply}.
 */
type LostReplyState = {
  late: (() => Promise<Array<D1Result>>) | null;
  outcome: 'none' | 'committed' | 'rolled back';
};

/**
 * Wraps `env.DB` so the first batch holding a statement `matches` accepts fails at once, as when D1
 * loses the reply, but is executed only after the next statement the caller runs: the commit lands
 * while the writer already handles the failure. The late batch's own outcome is recorded.
 */
function commitAfterLostReply(env: Env, matches: (query: string) => boolean) {
  const known = new WeakMap<
    D1PreparedStatement,
    { statement: D1PreparedStatement; query: string }
  >();
  const state: LostReplyState = {
    late: null,
    outcome: 'none',
  };
  const settleLate = async () => {
    const late = state.late;
    state.late = null;
    if (late !== null) {
      state.outcome = await late().then(
        () => 'committed' as const,
        () => 'rolled back' as const,
      );
    }
  };
  const wrap = (statement: D1PreparedStatement, query: string): D1PreparedStatement => {
    const wrapped = wrapD1Statement(statement, {
      onBind: (bound) => wrap(bound, query),
      after: settleLate,
    });
    known.set(wrapped, { statement, query });
    return wrapped;
  };
  let fired = false;
  const db = overrideD1(env.DB, {
    prepare: (query: string) => wrap(env.DB.prepare(query), query),
    batch: async <T = unknown>(statements: Array<D1PreparedStatement>) => {
      const real = statements.map((statement) => known.get(statement)?.statement ?? statement);
      if (!fired && statements.some((statement) => matches(known.get(statement)?.query ?? ''))) {
        fired = true;
        state.late = () => env.DB.batch(real);
        throw new Error('injected lost D1 reply');
      }

      const results = await env.DB.batch<T>(real);
      await settleLate();
      return results;
    },
  });
  return { env: { ...env, DB: db }, state };
}

/**
 * Creates an isolated repository for a publication or cascading-delete race.
 */
async function seedRepository(repository: string): Promise<void> {
  await testEnv.DB.prepare('INSERT INTO docker_repositories (name, normalized_name) VALUES (?, ?)')
    .bind(repository, repository)
    .run();
}

/**
 * Returns D1 time after all writer retention cutoffs, without a real wait.
 */
async function retirementTime(): Promise<number> {
  const row = await testEnv.DB.prepare('SELECT unixepoch() + ? AS time')
    .bind(RETIRE_AFTER_SECONDS)
    .first<{ time: number }>();
  return row?.time ?? 0;
}

describe('Docker durable object intents', () => {
  beforeAll(applyDockerTestMigrations);

  for (const kind of ['blob', 'manifest'] as const) {
    for (const deleteFails of [false, true]) {
      it(`refuses a ${kind} publication after cleanup claims its delayed R2 reply (${deleteFails ? 'delete retries' : 'object deleted'})`, async () => {
        const repository = `intent/${kind}-${deleteFails}`;
        await seedRepository(repository);
        const bytes = encoder.encode(
          kind === 'blob'
            ? repository
            : JSON.stringify({
                schemaVersion: 2,
                mediaType: MANIFEST_TYPE,
                artifactType: 'application/example',
                manifests: [],
                annotations: { repository },
              }),
        );
        const digest = await runDocker(testEnv, digestBytes(bytes));
        let key = '';
        const now = await retirementTime();
        const cleanupBucket = deleteFails
          ? overrideR2(testEnv.BUCKET, {
              delete: () => Promise.reject(new Error('injected delete failure')),
            })
          : testEnv.BUCKET;
        let observedAfterCleanup: { objectPresent: boolean; claimedAt: number | null } | undefined;
        const bucket = overrideR2(testEnv.BUCKET, {
          put: async (objectKey, value) => {
            key = objectKey;
            const object = await testEnv.BUCKET.put(objectKey, value);
            // R2 stored the bytes, but the writer has not received its reply.
            await runDocker({ ...testEnv, BUCKET: cleanupBucket }, runDockerCleanup(now));
            const head = await testEnv.BUCKET.head(key);
            const claimRow = await testEnv.DB.prepare(
              'SELECT claimed_at FROM docker_object_deletions WHERE object_key = ?',
            )
              .bind(key)
              .first<{ claimed_at: number | null }>();
            observedAfterCleanup = {
              objectPresent: head !== null,
              claimedAt: claimRow?.claimed_at ?? null,
            };
            return object;
          },
        });
        const env: Env = { ...testEnv, BUCKET: bucket };
        const publish = Effect.gen(function* () {
          if (kind === 'blob') {
            yield* BlobStore.use((store) =>
              store.commit(
                repository,
                digest,
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(bytes);
                    controller.close();
                  },
                }),
                bytes.length,
                null,
              ),
            );
            return;
          }

          yield* ManifestStore.use((store) =>
            store.put({
              repository,
              reference: 'latest',
              digest,
              bytes,
              manifest: parseManifestPayload(MANIFEST_TYPE, bytes),
              tags: ['latest'],
              credentialId: null,
              userAgent: null,
            }),
          );
        });
        const failure = await runDockerFailure(env, publish);
        expect(failure).toMatchObject({ _tag: 'ObjectIntentLost' });
        expect(observedAfterCleanup).toEqual({
          objectPresent: deleteFails,
          claimedAt: now,
        });
        await Promise.all(
          [
            ['docker_blobs', 'digest'],
            ['docker_repository_blobs', 'blob_digest'],
            ['docker_manifests', 'digest'],
            ['docker_tags', 'manifest_digest'],
          ].map(([table, field]) =>
            expect(
              testEnv.DB.prepare(`SELECT 1 FROM ${table} WHERE ${field} = ?`).bind(digest).first(),
            ).resolves.toBeNull(),
          ),
        );

        await expect(testEnv.BUCKET.head(key)).resolves.toBeNull();
        // Retrying creates a fresh key and publishes cleanly, without an intent.
        await runDocker(testEnv, publish);
        const row = await testEnv.DB.prepare(
          `SELECT r2_key FROM ${kind === 'blob' ? 'docker_blobs' : 'docker_manifests'} WHERE digest = ?`,
        )
          .bind(digest)
          .first<{ r2_key: string }>();
        expect(row?.r2_key).toBeDefined();
        await expect(testEnv.BUCKET.head(row?.r2_key ?? '')).resolves.not.toBeNull();
        await expect(
          testEnv.DB.prepare('SELECT 1 FROM docker_object_deletions WHERE object_key = ?')
            .bind(row?.r2_key)
            .first(),
        ).resolves.toBeNull();
      });
    }
  }

  for (const winner of ['publication', 'renewed grace'] as const) {
    it(`rechecks ${winner} atomically when claiming a selected object`, async () => {
      const bytes = encoder.encode(winner);
      const digest = await runDocker(testEnv, digestBytes(bytes));
      const key = `docker/blobs/claim-race/${winner}`;
      const now = await retirementTime();
      await testEnv.BUCKET.put(key, bytes);
      await testEnv.DB.prepare(
        'INSERT INTO docker_object_deletions (object_key, created_at) VALUES (?, 0)',
      )
        .bind(key)
        .run();
      const hooked = beforeD1Statement(
        testEnv,
        (query) => query.includes('SET claimed_at = COALESCE(claimed_at, ?)'),
        async () => {
          if (winner === 'publication') {
            await runDocker(testEnv, recordBlob(digest, bytes.length, key, null));
          } else {
            await testEnv.DB.prepare(
              'UPDATE docker_object_deletions SET created_at = ? WHERE object_key = ?',
            )
              .bind(now, key)
              .run();
          }
        },
      );
      await runDocker(hooked, runDockerCleanup(now));
      await expect(testEnv.BUCKET.head(key)).resolves.not.toBeNull();
      const blobRow = await testEnv.DB.prepare('SELECT r2_key FROM docker_blobs WHERE digest = ?')
        .bind(digest)
        .first();
      const deletionRow = await testEnv.DB.prepare(
        'SELECT claimed_at, created_at FROM docker_object_deletions WHERE object_key = ?',
      )
        .bind(key)
        .first();
      expect({ blobRow, deletionRow }).toEqual(
        winner === 'publication'
          ? { blobRow: { r2_key: key }, deletionRow: null }
          : { blobRow: null, deletionRow: { claimed_at: null, created_at: now } },
      );
    });
  }

  for (const timing of ['before retirement', 'after flag transfer'] as const) {
    it(`retains prefix cleanup when repository deletion cascades ${timing}`, async () => {
      const repository = `intent.writes/cascade-${timing.replaceAll(' ', '-')}`;
      const id = repository;
      const key = `docker/uploads/${repository}/data`;
      const marker = `${key}.writes/request`;
      await seedRepository(repository);
      await testEnv.DB.prepare(
        "INSERT INTO docker_uploads (id, repository_name, status, r2_key, expires_at) VALUES (?, ?, 'cancelled', ?, 1)",
      )
        .bind(id, repository, key)
        .run();
      await testEnv.DB.prepare(
        'INSERT INTO docker_object_deletions (object_key, upload_id, created_at) VALUES (?, ?, 0)',
      )
        .bind(marker, id)
        .run();
      await testEnv.BUCKET.put(`${key}.chunks/late`, 'late');
      let pendingBeforeDrop: number | null = null;
      const dropRepository = async () => {
        const pendingRow = await testEnv.DB.prepare(
          'SELECT cleanup_pending FROM docker_uploads WHERE id = ?',
        )
          .bind(id)
          .first<{ cleanup_pending: number }>();
        pendingBeforeDrop = pendingRow?.cleanup_pending ?? null;
        await testEnv.DB.prepare('DELETE FROM docker_repositories WHERE name = ?')
          .bind(repository)
          .run();
      };
      const hooked =
        timing === 'before retirement'
          ? beforeD1Statement(testEnv, matchesFlagTransfer, dropRepository)
          : afterD1Statement(testEnv, matchesFlagTransfer, dropRepository);
      const bucket = overrideR2(testEnv.BUCKET, {
        list: () => Promise.reject(new Error('prefix listing unavailable')),
      });
      const now = await retirementTime();
      await runDocker({ ...hooked, BUCKET: bucket }, runDockerCleanup(now));
      expect(pendingBeforeDrop).toBe(timing === 'after flag transfer' ? 1 : 0);
      await expect(
        testEnv.DB.prepare('SELECT id FROM docker_uploads WHERE id = ?').bind(id).first(),
      ).resolves.toBeNull();
      // The marker was replaced by the session's one durable prefix-sweep row.
      await expect(
        testEnv.DB.prepare(
          'SELECT object_key, sweep_prefix FROM docker_object_deletions WHERE object_key IN (?, ?)',
        )
          .bind(marker, `${key}.sweep`)
          .all(),
      ).resolves.toMatchObject({ results: [{ object_key: `${key}.sweep`, sweep_prefix: key }] });
      await expect(testEnv.BUCKET.head(`${key}.chunks/late`)).resolves.not.toBeNull();
      await runDocker(testEnv, runDockerCleanup(now + RETIRE_AFTER_SECONDS));
      await runDocker(testEnv, runDockerCleanup(now + 2 * RETIRE_AFTER_SECONDS));
      await expect(testEnv.BUCKET.list({ prefix: `${key}.chunks/` })).resolves.toMatchObject({
        objects: [],
      });
      await expect(
        testEnv.DB.prepare('SELECT 1 FROM docker_object_deletions WHERE object_key IN (?, ?)')
          .bind(marker, `${key}.sweep`)
          .first(),
      ).resolves.toBeNull();
    });
  }
});

describe('Docker writer-side object retirement', () => {
  beforeAll(applyDockerTestMigrations);

  for (const concurrent of [false, true]) {
    it(`keeps the blob object when the record batch commits but loses its reply (${concurrent ? 'with' : 'without'} a concurrent commit)`, async () => {
      const repository = `writer/blob-lost-${concurrent}`;
      const other = `${repository}-other`;
      await seedRepository(repository);
      await seedRepository(other);
      const bytes = encoder.encode(repository);
      const digest = await runDocker(testEnv, digestBytes(bytes));
      let fired = false;
      const lossy = afterD1Statement(
        testEnv,
        (query) => query.includes('INSERT INTO docker_blobs'),
        async () => {
          if (fired) {
            return;
          }

          fired = true;
          if (concurrent) {
            // Another repository commits the same bytes while the reply is lost:
            // it finds the committed row and its object, and links them.
            await runDocker(testEnv, commitBlob(other, digest, bytes));
          }

          throw new Error('injected lost D1 reply');
        },
      );
      const failure = await runDockerFailure(lossy, commitBlob(repository, digest, bytes));
      expect(failure).toMatchObject({ _tag: 'DatabaseError' });
      const row = await testEnv.DB.prepare('SELECT r2_key FROM docker_blobs WHERE digest = ?')
        .bind(digest)
        .first<{ r2_key: string }>();
      expect(row).not.toBeNull();
      // The committed row keeps its object, and no queue row can retire it.
      await expect(testEnv.BUCKET.head(row?.r2_key ?? '')).resolves.not.toBeNull();
      await expect(
        testEnv.DB.prepare('SELECT 1 FROM docker_object_deletions WHERE object_key = ?')
          .bind(row?.r2_key)
          .first(),
      ).resolves.toBeNull();
      const linked = await testEnv.DB.prepare(
        'SELECT repository_name FROM docker_repository_blobs WHERE blob_digest = ?',
      )
        .bind(digest)
        .first();
      expect(linked).toEqual(concurrent ? { repository_name: other } : null);
    });
  }

  for (const landing of [
    'before the retirement',
    'after the writer handled its failure',
  ] as const) {
    it(`keeps a manifest publication's object when its lost batch commits ${landing}`, async () => {
      const repository = `writer/manifest-${landing.split(' ')[0]}`;
      await seedRepository(repository);
      const bytes = indexBytes(repository);
      const digest = await runDocker(testEnv, digestBytes(bytes));
      const late = commitAfterLostReply(testEnv, isPublicationGuard);
      const env =
        landing === 'before the retirement'
          ? afterD1Statement(
              testEnv,
              (query) => query.includes('INSERT INTO docker_manifests'),
              () => {
                throw new Error('injected lost D1 reply');
              },
            )
          : late.env;
      const failure = await runDockerFailure(env, putIndex(repository, bytes, digest));
      expect(failure).toMatchObject({ _tag: 'DatabaseError' });
      const row = await testEnv.DB.prepare(
        'SELECT r2_key FROM docker_manifests WHERE repository_name = ? AND digest = ?',
      )
        .bind(repository, digest)
        .first<{ r2_key: string }>();
      const head = row === null ? null : await testEnv.BUCKET.head(row.r2_key);
      const tag = await testEnv.DB.prepare(
        'SELECT 1 FROM docker_tags WHERE repository_name = ? AND manifest_digest = ?',
      )
        .bind(repository, digest)
        .first();
      // Before retirement: the batch committed first and keeps its object.
      // After failure handling: the guard rolled it back, leaving no row or tag.
      expect({
        outcome: late.state.outcome,
        hasRow: row !== null,
        hasObject: head !== null,
        hasTag: tag !== null,
      }).toEqual(
        landing === 'before the retirement'
          ? { outcome: 'none', hasRow: true, hasObject: true, hasTag: true }
          : { outcome: 'rolled back', hasRow: false, hasObject: false, hasTag: false },
      );
    });
  }

  it('succeeds through the stored blob when cleanup claimed the intent of a duplicate commit', async () => {
    const repository = 'writer/blob-duplicate';
    await seedRepository(repository);
    const bytes = encoder.encode(repository);
    const digest = await runDocker(testEnv, digestBytes(bytes));
    const now = await retirementTime();
    let key = '';
    const bucket = overrideR2(testEnv.BUCKET, {
      put: async (objectKey, value) => {
        key = objectKey;
        const object = await testEnv.BUCKET.put(objectKey, value);
        // While this reply is delayed, another write stores the same bytes
        // and the cleanup retires this write's intent.
        await runDocker(testEnv, commitBlob(repository, digest, bytes));
        await runDocker(testEnv, runDockerCleanup(now));
        return object;
      },
    });
    await expect(
      runDocker({ ...testEnv, BUCKET: bucket }, commitBlob(repository, digest, bytes)),
    ).resolves.toEqual({ digest, size: bytes.length });

    const row = await testEnv.DB.prepare('SELECT r2_key FROM docker_blobs WHERE digest = ?')
      .bind(digest)
      .first<{ r2_key: string }>();
    expect(row?.r2_key).not.toBe(key);
    await expect(testEnv.BUCKET.head(row?.r2_key ?? '')).resolves.not.toBeNull();
    await expect(testEnv.BUCKET.head(key)).resolves.toBeNull();
  });

  it('refuses to move a blob row to a claimed object when the row points at a missing object', async () => {
    const repository = 'writer/blob-replace';
    await seedRepository(repository);
    const bytes = encoder.encode(repository);
    const digest = await runDocker(testEnv, digestBytes(bytes));
    const missing = `docker/blobs/replace-race/${digest}/missing`;
    await testEnv.DB.prepare('INSERT INTO docker_blobs (digest, size, r2_key) VALUES (?, ?, ?)')
      .bind(digest, bytes.length, missing)
      .run();
    const now = await retirementTime();
    let key = '';
    const bucket = overrideR2(testEnv.BUCKET, {
      put: (objectKey, value) => {
        key = objectKey;
        return testEnv.BUCKET.put(objectKey, value);
      },
    });
    // The insert conflicts with the row; before the commit takes the row over,
    // the cleanup claims (and deletes) the commit's own object.
    const racing = beforeD1Statement(
      { ...testEnv, BUCKET: bucket },
      (query) => query.includes('UPDATE docker_blobs'),
      async () => {
        await runDocker(testEnv, runDockerCleanup(now));
      },
    );
    const failure = await runDockerFailure(racing, commitBlob(repository, digest, bytes));
    expect(failure).toMatchObject({ _tag: 'ObjectIntentLost' });
    // The replace batch rolled back: the row still names its old key, not the retired one.
    await expect(
      testEnv.DB.prepare('SELECT r2_key FROM docker_blobs WHERE digest = ?').bind(digest).first(),
    ).resolves.toEqual({ r2_key: missing });
    await expect(testEnv.BUCKET.head(key)).resolves.toBeNull();
  });

  it('rechecks references when claiming a selected key that is still queued', async () => {
    const bytes = encoder.encode('referenced while queued');
    const digest = await runDocker(testEnv, digestBytes(bytes));
    const key = 'docker/blobs/claim-race/referenced-while-queued';
    const now = await retirementTime();
    await testEnv.BUCKET.put(key, bytes);
    await testEnv.DB.prepare(
      'INSERT INTO docker_object_deletions (object_key, created_at) VALUES (?, 0)',
    )
      .bind(key)
      .run();
    // Between the select and the claim a row starts referencing the key, and
    // the key stays queued (the trigger path, without a dequeue).
    const hooked = beforeD1Statement(
      testEnv,
      (query) => query.includes('SET claimed_at = COALESCE(claimed_at, ?)'),
      async () => {
        await testEnv.DB.prepare(
          'INSERT OR IGNORE INTO docker_blobs (digest, size, r2_key) VALUES (?, ?, ?)',
        )
          .bind(digest, bytes.length, key)
          .run();
      },
    );
    await runDocker(hooked, runDockerCleanup(now));

    await expect(testEnv.BUCKET.head(key)).resolves.not.toBeNull();
    await expect(
      testEnv.DB.prepare('SELECT claimed_at FROM docker_object_deletions WHERE object_key = ?')
        .bind(key)
        .first(),
    ).resolves.toEqual({ claimed_at: null });
  });

  it('keeps a deleted key as a claimed tombstone and deletes a put that lands after the first delete', async () => {
    const key = 'docker/manifests/tombstone/late-put.json';
    const now = await retirementTime();
    await testEnv.DB.prepare(
      'INSERT INTO docker_object_deletions (object_key, created_at) VALUES (?, 0)',
    )
      .bind(key)
      .run();
    const queued = () =>
      testEnv.DB.prepare('SELECT claimed_at FROM docker_object_deletions WHERE object_key = ?')
        .bind(key)
        .first();

    await runDocker(testEnv, runDockerCleanup(now));
    // The key was claimed and deleted; the claimed row stays and blocks publication.
    await expect(queued()).resolves.toEqual({ claimed_at: now });
    // A put issued before the claim lands late.
    await testEnv.BUCKET.put(key, 'late');
    await runDocker(testEnv, runDockerCleanup(now + 60));
    await expect(testEnv.BUCKET.head(key)).resolves.not.toBeNull();

    await runDocker(testEnv, runDockerCleanup(now + 60 * 60 + 1));
    await expect(queued()).resolves.toEqual({ claimed_at: now });
    await runDocker(testEnv, runDockerCleanup(now + MAX_OBJECT_WRITER_SECONDS + 60 * 60 + 2));

    await expect(testEnv.BUCKET.head(key)).resolves.toBeNull();
    await expect(queued()).resolves.toBeNull();
  });

  for (const kind of ['blob', 'manifest'] as const) {
    it(`restores cleanup for a ${kind} put settling after FINAL tombstone removal`, async () => {
      const repository = `final-tombstone/${kind}`;
      await seedRepository(repository);
      const bytes = kind === 'blob' ? encoder.encode(repository) : indexBytes(repository);
      const digest = await runDocker(testEnv, digestBytes(bytes));
      const now = await retirementTime();
      let key = '';
      let afterFirstCleanup: { claimed_at: number | null } | null = null;
      let afterFinalCleanup: { present: number } | null | 'unread' = 'unread';
      const bucket = overrideR2(testEnv.BUCKET, {
        delete: async () => {
          throw new Error('injected writer delete failure');
        },
        put: async (objectKey, value) => {
          key = objectKey;
          // Hold the put before it consumes bytes; move the scheduler's
          // time past BOTH deletes while the writer's Clock stays live.
          await runDocker(testEnv, runDockerCleanup(now));
          afterFirstCleanup = await testEnv.DB.prepare(
            'SELECT claimed_at FROM docker_object_deletions WHERE object_key = ?',
          )
            .bind(key)
            .first<{ claimed_at: number | null }>();
          await runDocker(testEnv, runDockerCleanup(now + MAX_OBJECT_WRITER_SECONDS + 60 * 60 + 1));
          afterFinalCleanup = await testEnv.DB.prepare(
            'SELECT 1 AS present FROM docker_object_deletions WHERE object_key = ?',
          )
            .bind(key)
            .first<{ present: number }>();
          return testEnv.BUCKET.put(objectKey, value);
        },
      });
      const publication = Effect.gen(function* () {
        if (kind === 'blob') {
          yield* commitBlob(repository, digest, bytes);
        } else {
          yield* putIndex(repository, bytes, digest);
        }
      });
      const failure = await runDockerFailure({ ...testEnv, BUCKET: bucket }, publication);
      expect(afterFirstCleanup).toEqual({ claimed_at: now });
      expect(afterFinalCleanup).toBeNull();
      expect(failure).toMatchObject({ _tag: 'ObjectIntentLost' });
      await expect(
        testEnv.DB.prepare('SELECT claimed_at FROM docker_object_deletions WHERE object_key = ?')
          .bind(key)
          .first(),
      ).resolves.not.toBeNull();
      // The writer's immediate delete failed; the recreated obligation owns the object.
      await expect(testEnv.BUCKET.head(key)).resolves.not.toBeNull();
      await runDocker(testEnv, runDockerCleanup(now + 2 * (MAX_OBJECT_WRITER_SECONDS + 60 * 60)));
      await runDocker(testEnv, runDockerCleanup(now + 3 * (MAX_OBJECT_WRITER_SECONDS + 60 * 60)));
      await expect(testEnv.BUCKET.head(key)).resolves.toBeNull();
      const table = kind === 'blob' ? 'docker_blobs' : 'docker_manifests';
      await expect(
        testEnv.DB.prepare(`SELECT 1 FROM ${table} WHERE digest = ?`).bind(digest).first(),
      ).resolves.toBeNull();
    });
  }

  it('stops draining when the claim refuses a whole page and leaves the budget to the prefix sweep', async () => {
    const key = 'docker/manifests/stuck/refused.json';
    const prefix = 'docker/uploads/stuck/gone/data';
    const now = await retirementTime();
    await testEnv.BUCKET.put(key, 'stuck');
    await testEnv.BUCKET.put(`${prefix}.chunks/1-0-x`, 'stray');
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        'INSERT INTO docker_object_deletions (object_key, created_at) VALUES (?, 0)',
      ).bind(key),
      testEnv.DB.prepare(
        'INSERT INTO docker_object_deletions (object_key, sweep_prefix, sweep_upload_id, created_at) VALUES (?, ?, ?, 0)',
      ).bind(`${prefix}.sweep`, prefix, 'stuck-gone'),
    ]);
    let selects = 0;
    // A row the select keeps returning but the claim always refuses.
    const db = overrideD1(testEnv.DB, {
      prepare: (query: string) => {
        if (query.includes('SELECT d.object_key, d.upload_id FROM docker_object_deletions d')) {
          selects += 1;
        }

        if (query.includes('SET claimed_at = COALESCE(claimed_at, ?)')) {
          return testEnv.DB.prepare('SELECT NULL AS object_key WHERE 0 AND ? AND ? AND ?');
        }

        return testEnv.DB.prepare(query);
      },
    });
    const result = await runDocker({ ...testEnv, DB: db }, runDockerCleanup(now));

    expect(selects).toBe(1);
    expect(result.orphanedUploads).toBe(1);
    await expect(testEnv.BUCKET.list({ prefix: `${prefix}.chunks/` })).resolves.toMatchObject({
      objects: [],
    });
    await expect(testEnv.BUCKET.head(key)).resolves.not.toBeNull();
  }, 60_000);

  it('retires a prefix-sweep row only after a listing of its prefix came back empty', async () => {
    const prefix = 'docker/uploads/sweep-confirm/gone/data';
    const chunk = `${prefix}.chunks/1-0-x`;
    const now = await retirementTime();
    await testEnv.BUCKET.put(chunk, 'stray');
    await testEnv.DB.prepare(
      'INSERT INTO docker_object_deletions (object_key, sweep_prefix, sweep_upload_id, created_at) VALUES (?, ?, ?, 0)',
    )
      .bind(`${prefix}.sweep`, prefix, 'sweep-confirm-gone')
      .run();
    let swallowed = false;
    // R2 acknowledges the first delete of the chunk without deleting it.
    const bucket = overrideR2(testEnv.BUCKET, {
      delete: async (keys) => {
        if (!swallowed && (Array.isArray(keys) ? keys : [keys]).includes(chunk)) {
          swallowed = true;
          return;
        }

        return testEnv.BUCKET.delete(keys);
      },
    });
    await runDocker({ ...testEnv, BUCKET: bucket }, runDockerCleanup(now));

    expect(swallowed).toBe(true);
    // The first sweep counts only once a listing showed the prefix empty, so the chunk is gone too.
    await expect(testEnv.BUCKET.head(chunk)).resolves.toBeNull();
    await expect(
      testEnv.DB.prepare('SELECT claimed_at FROM docker_object_deletions WHERE object_key = ?')
        .bind(`${prefix}.sweep`)
        .first(),
    ).resolves.toEqual({ claimed_at: now });
    // The row then waits for its final sweep, which retires it.
    await runDocker(testEnv, runDockerCleanup(now + MAX_OBJECT_WRITER_SECONDS + 60 * 60));
    await expect(
      testEnv.DB.prepare('SELECT 1 FROM docker_object_deletions WHERE object_key = ?')
        .bind(`${prefix}.sweep`)
        .first(),
    ).resolves.toBeNull();
  });
});

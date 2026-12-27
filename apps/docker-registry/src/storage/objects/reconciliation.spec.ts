import { it as effectIt } from '@effect/vitest';
import { Hashing } from '@tarlane/crypto';
import { parseManifestPayload } from '@tarlane/oci';
import { Effect, Fiber, Layer, Logger, Ref, References, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { Env } from '../../env.ts';

import { makeDockerLayer } from '../../runtime/layer.ts';
import { beforeD1Statement, countD1Statements, spyOnD1Binds } from '../../test/d1-spy.ts';
import { applyDockerTestMigrations, testEnv } from '../../test/docker-auth.ts';
import { overrideR2, withUploadedDate } from '../../test/r2-spy.ts';
import { runDocker, runDockerFailure } from '../../test/run.ts';
import { runDockerCleanup } from '../cleanup/index.ts';
import { ManifestStore } from '../manifests/index.ts';
import { BlobStore, digestBytes } from './blobs.ts';
import { MAX_MANIFEST_WRITER_SECONDS, MAX_OBJECT_WRITER_SECONDS } from './intents.ts';
import { reconcileDockerObjects } from './reconciliation.ts';

const DAY_SECONDS = 24 * 60 * 60;
const RETIRE_SECONDS = MAX_OBJECT_WRITER_SECONDS + 60 * 60 + 1;

/**
 * Encodes a minimal empty OCI index manifest body as JSON.
 */
const encodeEmptyIndex = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      schemaVersion: Schema.Number,
      manifests: Schema.Array(Schema.Unknown),
    }),
  ),
);

/**
 * Decodes reconciliation candidate arrays bound into `json_each(?)`.
 */
const decodeReconcileCandidates = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        key: Schema.String,
        session: Schema.String,
      }),
    ),
  ),
);

/**
 * Log annotations emitted by reconciliation runs.
 */
type ReconcileLogAnnotations = {
  event?: unknown;
  reconciledObjects?: unknown;
  cursorReset?: unknown;
  listedObjects?: unknown;
  candidateObjects?: unknown;
  wrapped?: unknown;
};

/**
 * Result returned by {@link listSpy}.
 */
type ListSpyResult = {
  env: Env;
  options: Array<R2ListOptions | undefined>;
  listed: Array<string>;
};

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
 * Drains every object currently in `testEnv.BUCKET`.
 */
async function drainTestBucket(): Promise<void> {
  const page = await testEnv.BUCKET.list({ limit: 1000 });
  if (page.objects.length === 0) {
    return;
  }

  await testEnv.BUCKET.delete(page.objects.map((object) => object.key));
  return drainTestBucket();
}

/**
 * Buffers any `R2Bucket.put` value into an `ArrayBuffer` without casting to `BodyInit`.
 */
async function bufferPutValue(
  value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
): Promise<ArrayBuffer> {
  if (value === null) {
    return new ArrayBuffer(0);
  }

  if (value instanceof ArrayBuffer) {
    return value;
  }

  if (ArrayBuffer.isView(value)) {
    return new Response(value).arrayBuffer();
  }

  if (typeof value === 'string' || value instanceof Blob || value instanceof ReadableStream) {
    return new Response(value).arrayBuffer();
  }

  return new ArrayBuffer(0);
}

/**
 * Runs only the reconciliation with an independent bounded object allowance and resolves the
 * allowance left over (the objects it deleted were taken from it).
 */
async function reconcile(env: Env, now: number, allowance = 5000) {
  return (await reconcileRun(env, now, allowance)).remaining;
}

/**
 * Runs the reconciliation and resolves its result, allowance left and log entries.
 */
function reconcileRun(env: Env, now: number, allowance = 5000) {
  const logged: Array<{ level: string; annotations: ReconcileLogAnnotations }> = [];
  const logger = Logger.make<unknown, void>(({ logLevel, fiber }) => {
    const raw = fiber.getRef(References.CurrentLogAnnotations);
    logged.push({
      level: logLevel,
      annotations: {
        event: raw.event,
        reconciledObjects: raw.reconciledObjects,
        cursorReset: raw.cursorReset,
        listedObjects: raw.listedObjects,
        candidateObjects: raw.candidateObjects,
        wrapped: raw.wrapped,
      },
    });
  });
  return runDocker(
    env,
    Effect.gen(function* () {
      const budget = yield* Ref.make(allowance);
      const reconciled = yield* reconcileDockerObjects(now, budget);
      return { reconciled, remaining: yield* Ref.get(budget), logged };
    }).pipe(Effect.provide(Logger.layer([logger]))),
  );
}

/**
 * Reads the persisted reconciliation cursor and failure count.
 */
function reconciliationState() {
  return testEnv.DB.prepare(
    'SELECT cursor, list_failures FROM docker_object_reconciliation WHERE id = 1',
  ).first<{
    cursor: string;
    list_failures: number;
  }>();
}

/**
 * Wraps the bucket so `list` records its options and may be replaced.
 */
function listSpy(
  list?: (target: R2Bucket, options: R2ListOptions | undefined) => Promise<R2Objects>,
): ListSpyResult {
  const options: Array<R2ListOptions | undefined> = [];
  const listed: Array<string> = [];
  const bucket = overrideR2(testEnv.BUCKET, {
    list: async (value) => {
      options.push(value);
      const page = await (list ? list(testEnv.BUCKET, value) : testEnv.BUCKET.list(value));
      listed.push(...page.objects.map((object) => object.key));
      return page;
    },
  });
  return { env: { ...testEnv, BUCKET: bucket }, options, listed };
}

/**
 * Seconds after which an object just put counts as old enough to reconcile.
 */
async function agedNow(key: string): Promise<number> {
  const object = await testEnv.BUCKET.head(key);
  return Math.ceil((object?.uploaded.getTime() ?? 0) / 1000) + DAY_SECONDS + 60;
}

describe('Docker late-object reconciliation', () => {
  beforeAll(applyDockerTestMigrations);

  // Storage is shared by the specs of this file: every spec starts a new pass
  // over a bucket holding only its own objects, so none depends on the order.
  beforeEach(async () => {
    await drainTestBucket();
    await testEnv.DB.prepare(
      `UPDATE docker_object_reconciliation SET cursor = '', list_failures = 0`,
    ).run();
  });

  for (const kind of ['blob', 'manifest'] as const) {
    effectIt.effect(
      `reconciles a consumed ${kind} put landing after timeout and final tombstone retirement`,
      () =>
        Effect.gen(function* () {
          const repository = `reconcile/timeout-${kind}`;
          yield* Effect.promise(() =>
            testEnv.DB.prepare(
              'INSERT INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
            )
              .bind(repository, repository)
              .run(),
          );
          const mediaType = 'application/vnd.oci.image.index.v1+json';
          const bytes = new TextEncoder().encode(
            kind === 'blob' ? repository : encodeEmptyIndex({ schemaVersion: 2, manifests: [] }),
          );
          const digest = yield* digestBytes(bytes).pipe(Effect.provide(Hashing.layer));
          let key = '';
          let release: (() => void) | undefined;
          let consumed: (() => void) | undefined;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          const ready = new Promise<void>((resolve) => {
            consumed = resolve;
          });
          let landed: Promise<R2Object | null> | undefined;
          const bucket = overrideR2(testEnv.BUCKET, {
            put: async (objectKey, value) => {
              key = objectKey;
              // R2 owns all bytes before expiry; stream cancellation cannot
              // stop this already-consumed write from landing later.
              const buffered = await bufferPutValue(value);
              landed = gate.then(() => testEnv.BUCKET.put(objectKey, buffered));
              consumed?.();
              return landed;
            },
          });
          const publication = Effect.gen(function* () {
            if (kind === 'blob') {
              return yield* BlobStore.use((store) =>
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
            }

            return yield* ManifestStore.use((store) =>
              store.put({
                repository,
                reference: digest,
                digest,
                bytes,
                manifest: parseManifestPayload(mediaType, bytes),
                tags: [],
                credentialId: null,
                userAgent: null,
              }),
            );
          });
          const writer = yield* publication.pipe(
            Effect.uninterruptible,
            Effect.provide(Layer.fresh(makeDockerLayer({ ...testEnv, BUCKET: bucket }))),
            Effect.forkChild,
          );
          yield* Effect.promise(() => ready);
          const lifetime =
            kind === 'blob' ? MAX_OBJECT_WRITER_SECONDS : MAX_MANIFEST_WRITER_SECONDS;
          yield* TestClock.adjust(`${lifetime} seconds`);
          const failure = yield* Effect.flip(Fiber.join(writer));
          expect(failure).toMatchObject({ _tag: 'ObjectIntentLost' });
          yield* Effect.promise(async () => {
            const clock = await testEnv.DB.prepare('SELECT unixepoch() AS now').first<{
              now: number;
            }>();
            const now = clock?.now ?? 0;
            await runDocker(testEnv, runDockerCleanup(now + RETIRE_SECONDS));
            await runDocker(testEnv, runDockerCleanup(now + 2 * RETIRE_SECONDS));
            await expect(
              testEnv.DB.prepare('SELECT 1 FROM docker_object_deletions WHERE object_key = ?')
                .bind(key)
                .first(),
            ).resolves.toBeNull();
            release?.();
            await landed;
            await expect(testEnv.BUCKET.head(key)).resolves.not.toBeNull();
            await runDocker(testEnv, runDockerCleanup(now + DAY_SECONDS + 60));
            await expect(testEnv.BUCKET.head(key)).resolves.toBeNull();
          }).pipe(Effect.ensuring(Effect.sync(() => release?.())));
        }),
      15_000,
    );
  }

  it('preserves referenced objects, live intents and fresh orphans while the cursor advances and wraps', async () => {
    const prefix = 'docker/uploads/reconcile/cursor/data';
    const keys = Array.from(
      { length: 2450 },
      (_, index) => `${prefix}.chunks/${String(index).padStart(4, '0')}`,
    );
    await runSequentially(
      Array.from({ length: Math.ceil(keys.length / 100) }, (_, chunk) => chunk * 100),
      async (index) => {
        await Promise.all(
          keys.slice(index, index + 100).map((key) => testEnv.BUCKET.put(key, 'x')),
        );
      },
    );

    const now = await agedNow(keys[0] ?? '');
    await testEnv.DB.prepare(
      'INSERT INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
    )
      .bind('reconcile/cursor', 'reconcile/cursor')
      .run();
    await testEnv.DB.prepare(`INSERT INTO docker_uploads (id, repository_name, r2_key, r2_chunks_json, expires_at)
      VALUES ('cursor-session', 'reconcile/cursor', ?, ?, ?)`)
      .bind(prefix, JSON.stringify([{ key: keys[0], offset: 0, size: 1 }]), now + DAY_SECONDS)
      .run();
    await testEnv.DB.prepare(`INSERT INTO docker_uploads (id, repository_name, r2_key, r2_chunks_json, expires_at)
      VALUES ('legacy-session', 'reconcile/cursor', 'legacy-session-key', ?, ?)`)
      .bind(JSON.stringify([{ key: keys[3], offset: 0, size: 1 }]), now + DAY_SECONDS)
      .run();
    await testEnv.DB.prepare(
      'INSERT INTO docker_object_deletions (object_key, created_at) VALUES (?, ?)',
    )
      .bind(keys[1], now)
      .run();
    const listLimits: Array<number> = [];
    const bucket = overrideR2(testEnv.BUCKET, {
      list: async (options) => {
        listLimits.push(options?.limit ?? 0);
        const page = await testEnv.BUCKET.list(options);
        return {
          ...page,
          objects: page.objects.map((object) =>
            object.key === keys[2] ? withUploadedDate(object, new Date(now * 1000)) : object,
          ),
        };
      },
    });
    const counted = countD1Statements({ ...testEnv, BUCKET: bucket });
    const binds = spyOnD1Binds(counted.env);
    const cursors: Array<string> = [];
    const reconciled: Array<number> = [];
    await runSequentially([0, 1, 2], async () => {
      const before = counted.statements();
      const result = await reconcileRun(binds.env, now);
      expect(5000 - result.remaining).toBeLessThanOrEqual(1000);
      expect(5000 - result.remaining).toBe(result.reconciled);
      expect(counted.statements() - before).toBeLessThanOrEqual(4);
      expect(result.logged).toContainEqual({
        level: 'Warn',
        annotations: expect.objectContaining({
          event: 'docker.cleanup.reconcile',
          reconciledObjects: result.reconciled,
        }),
      });
      reconciled.push(result.reconciled);
      cursors.push((await reconciliationState())?.cursor ?? '');
    });

    expect(cursors[0]).not.toBe('');
    expect(cursors[1]).not.toBe(cursors[0]);
    expect(cursors[2]).toBe('');
    // One listing of up to 1,000 keys per run; the four protected keys are in the first page.
    expect(listLimits).toEqual([1000, 1000, 1000]);
    expect(reconciled).toEqual([996, 1000, 450]);
    expect(Math.max(...binds.bindCounts)).toBeLessThanOrEqual(100);
    await Promise.all(
      keys.slice(0, 4).map((key) => expect(testEnv.BUCKET.head(key)).resolves.not.toBeNull()),
    );

    await expect(testEnv.BUCKET.list({ prefix })).resolves.toMatchObject({
      objects: [
        expect.objectContaining({ key: keys[0] }),
        expect.objectContaining({ key: keys[1] }),
        expect.objectContaining({ key: keys[2] }),
        expect.objectContaining({ key: keys[3] }),
      ],
    });
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        testEnv.BUCKET.put(`${prefix}.chunks/new-${index}`, 'late'),
      ),
    );
    const before = counted.statements();
    expect(await reconcile(binds.env, now, 3)).toBe(3);
    // The first three keys are protected; scanning them still consumes only
    // one bounded listing, and a future pass will reach the rest.
    expect(listLimits.at(-1)).toBe(3);
    expect(counted.statements() - before).toBeLessThanOrEqual(4);
    expect(await reconcile(binds.env, now, 3)).toBe(1);
  }, 60_000);

  it('rechecks references and marker intents atomically at the deletion claim', async () => {
    const key = 'docker/blobs/reconcile/claim';
    const chunk = 'docker/uploads/reconcile/claim/data.chunks/late';
    const manifest = 'docker/manifests/reconcile/claim';
    await testEnv.BUCKET.put(key, 'x');
    await testEnv.BUCKET.put(chunk, 'x');
    await testEnv.BUCKET.put(manifest, '{}');
    const now = await agedNow(key);
    let claimed = false;
    const spied = spyOnD1Binds(testEnv);
    const hooked = beforeD1Statement(
      spied.env,
      (query) => query.includes('SELECT json_extract(c.value'),
      async () => {
        claimed = true;
        await testEnv.DB.prepare(
          'INSERT INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
        )
          .bind('reconcile/claim', 'reconcile/claim')
          .run();
        await testEnv.DB.prepare(`INSERT INTO docker_manifests (repository_name, digest, media_type, size, manifest_json, r2_key)
          VALUES ('reconcile/claim', ?, 'application/vnd.oci.image.index.v1+json', 2, '{}', ?)`)
          .bind(`sha256:${'f'.repeat(64)}`, manifest)
          .run();
        await testEnv.DB.prepare('INSERT INTO docker_blobs (digest, size, r2_key) VALUES (?, 1, ?)')
          .bind(`sha256:${'e'.repeat(64)}`, key)
          .run();
        await testEnv.DB.prepare(
          'INSERT INTO docker_object_deletions (object_key, upload_id) VALUES (?, ?)',
        )
          .bind('docker/uploads/reconcile/claim/data.writes/live', 'live-writer')
          .run();
      },
    );
    const run = await reconcileRun(hooked, now, 20);
    expect(claimed).toBe(true);
    // The claim really considered the three objects: only its rechecks keep them.
    const claim = spied.binds.find((bind) => bind.query.includes('SELECT json_extract(c.value'));
    expect(decodeReconcileCandidates(String(claim?.values[1]))).toEqual([
      { key, session: key },
      { key: manifest, session: manifest },
      { key: chunk, session: 'docker/uploads/reconcile/claim/data' },
    ]);
    expect(run.reconciled).toBe(0);
    await expect(testEnv.BUCKET.head(key)).resolves.not.toBeNull();
    await expect(testEnv.BUCKET.head(chunk)).resolves.not.toBeNull();
    await expect(testEnv.BUCKET.head(manifest)).resolves.not.toBeNull();
    await expect(
      testEnv.DB.prepare(
        'SELECT claimed_at FROM docker_object_deletions WHERE object_key IN (?, ?)',
      )
        .bind(key, chunk)
        .all(),
    ).resolves.toMatchObject({ results: [] });
  });

  it('keeps an aged legacy multipart object stored at its session key', async () => {
    const session = 'docker/uploads/reconcile/legacy-multipart/data';
    const orphan = 'docker/uploads/reconcile/legacy-multipart/orphan';
    await testEnv.BUCKET.put(session, 'multipart');
    await testEnv.BUCKET.put(orphan, 'x');
    const now = await agedNow(session);
    await testEnv.DB.prepare(
      'INSERT INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
    )
      .bind('reconcile/legacy-multipart', 'reconcile/legacy-multipart')
      .run();
    // Legacy multipart sessions wrote their object at the session key itself, with no chunk list.
    await testEnv.DB.prepare(`INSERT INTO docker_uploads (id, repository_name, r2_key, r2_chunks_json, expires_at)
      VALUES ('legacy-multipart', 'reconcile/legacy-multipart', ?, '[]', ?)`)
      .bind(session, now + DAY_SECONDS)
      .run();
    const spy = listSpy();
    const run = await reconcileRun(spy.env, now);

    expect(spy.listed).toEqual([session, orphan]);
    expect(run.reconciled).toBe(1);
    await expect(testEnv.BUCKET.head(session)).resolves.not.toBeNull();
    await expect(testEnv.BUCKET.head(orphan)).resolves.toBeNull();
  });

  it('lists only the docker/ prefix and keeps aged objects outside the registry namespaces', async () => {
    // npm shares the bucket; `docker/other/` is no registry namespace (see keys.ts).
    const outside = ['docker/other/x', 'dockerfile/x', 'packages/x'];
    const orphan = 'docker/blobs/reconcile/namespace-orphan';
    await Promise.all([...outside, orphan].map((key) => testEnv.BUCKET.put(key, 'x')));

    const spy = listSpy();
    const run = await reconcileRun(spy.env, await agedNow('packages/x'));

    expect(spy.options).toEqual([expect.objectContaining({ prefix: 'docker/' })]);
    expect(spy.listed).toEqual([orphan, 'docker/other/x']);
    expect(run.reconciled).toBe(1);
    await expect(testEnv.BUCKET.head(orphan)).resolves.toBeNull();
    await Promise.all(
      outside.map((key) => expect(testEnv.BUCKET.head(key)).resolves.not.toBeNull()),
    );
  });

  it('never moves the cursor backwards when two runs overlap', async () => {
    const keys = Array.from(
      { length: 12 },
      (_, index) => `docker/blobs/reconcile/overlap/${String(index).padStart(2, '0')}`,
    );
    await Promise.all(keys.map((key) => testEnv.BUCKET.put(key, 'fresh')));
    // Fresh objects are never candidates, so every run only lists and advances.
    const now = Math.floor(Date.now() / 1000);
    const inner: Array<string> = [];
    // Two complete runs land between the outer run's listing and its cursor write.
    const hooked = beforeD1Statement(
      testEnv,
      (query) => query.includes('INSERT INTO docker_object_reconciliation (id, cursor)'),
      async () => {
        await reconcile(testEnv, now, 4);
        inner.push((await reconciliationState())?.cursor ?? '');
        await reconcile(testEnv, now, 4);
        inner.push((await reconciliationState())?.cursor ?? '');
      },
    );
    await reconcile(hooked, now, 4);

    expect(inner[0]).not.toBe('');
    expect(inner[1]).not.toBe(inner[0]);
    await expect(reconciliationState()).resolves.toEqual({ cursor: inner[1], list_failures: 0 });
    const spy = listSpy();
    await reconcile(spy.env, now, 4);
    expect(spy.listed).toEqual(keys.slice(8, 12));
  });

  it('drops a stored cursor after three consecutive failed listings and starts a new pass', async () => {
    const keys = [
      'docker/blobs/reconcile/failing/0',
      'docker/blobs/reconcile/failing/1',
      'docker/blobs/reconcile/failing/2',
    ];
    await Promise.all(keys.map((key) => testEnv.BUCKET.put(key, 'fresh')));
    const now = Math.floor(Date.now() / 1000);
    await reconcile(testEnv, now, 2);
    const stored = (await reconciliationState())?.cursor ?? '';
    expect(stored).not.toBe('');
    // The stored cursor is not accepted (for example after it expired).
    const failing = listSpy(async (target, options) => {
      if (options?.cursor !== undefined) {
        throw new Error('invalid cursor');
      }

      return target.list(options);
    });
    const logged: Array<ReconcileLogAnnotations> = [];
    const logger = Logger.make<unknown, void>(({ fiber }) => {
      const raw = fiber.getRef(References.CurrentLogAnnotations);
      logged.push({ event: raw.event, cursorReset: raw.cursorReset });
    });
    const failOnce = () =>
      runDockerFailure(
        failing.env,
        reconcileDockerObjects(now, Ref.makeUnsafe(2)).pipe(Effect.provide(Logger.layer([logger]))),
      );

    await runSequentially([1, 2], async (failures) => {
      await expect(failOnce()).resolves.toMatchObject({ _tag: 'StorageError' });
      await expect(reconciliationState()).resolves.toEqual({
        cursor: stored,
        list_failures: failures,
      });
    });

    await expect(failOnce()).resolves.toMatchObject({ _tag: 'StorageError' });
    await expect(reconciliationState()).resolves.toEqual({ cursor: '', list_failures: 0 });
    expect(logged.map((entry) => [entry.event, entry.cursorReset])).toEqual([
      ['docker.cleanup.reconcile_list_failed', false],
      ['docker.cleanup.reconcile_list_failed', false],
      ['docker.cleanup.reconcile_list_failed', true],
    ]);

    await reconcile(failing.env, now, 2);

    expect(failing.options.at(-1)?.cursor).toBeUndefined();
    expect(failing.listed.slice(-2)).toEqual(keys.slice(0, 2));
    await expect(reconciliationState()).resolves.toMatchObject({ list_failures: 0 });
  });
});

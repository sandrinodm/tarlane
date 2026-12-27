import { beforeAll, expect, layer } from '@effect/vitest';
import { bucketForInterruptedWrites } from '@tarlane/storage/test';
import { Clock, Effect, Fiber, Layer, Schema } from 'effect';
import { TestClock } from 'effect/testing';

import type { Env } from '../../env.ts';
import type { DockerServices } from '../../runtime/layer.ts';

import { makeDockerLayer } from '../../runtime/layer.ts';
import {
  afterD1Statement,
  beforeD1Statement,
  countD1Statements,
  overrideD1,
} from '../../test/d1-spy.ts';
import { applyDockerTestMigrations, testEnv } from '../../test/docker-auth.ts';
import { overrideR2, spyOnR2 } from '../../test/r2-spy.ts';
import { runDocker } from '../../test/run.ts';
import { OBJECT_DELETION_GRACE_SECONDS, runDockerCleanup } from '../cleanup/index.ts';
import { BlobDigestInvalid, BlobDigestMismatch, digestBytes } from '../objects/blobs.ts';
import { dockerBlobKey } from '../objects/keys.ts';
import {
  MAX_UPLOAD_WRITER_SECONDS,
  UploadBodyLengthError,
  UploadConflictError,
  UploadSessions,
  UploadTooLargeError,
} from './index.ts';

/**
 * Service methods as plain functions, so the cases read as the operations they test.
 */
const startUpload = (...args: Parameters<UploadSessions['Service']['start']>) =>
  UploadSessions.use((sessions) => sessions.start(...args));
const getUpload = (...args: Parameters<UploadSessions['Service']['get']>) =>
  UploadSessions.use((sessions) => sessions.get(...args));
const appendUploadChunk = (...args: Parameters<UploadSessions['Service']['append']>) =>
  UploadSessions.use((sessions) => sessions.append(...args));
const commitUpload = (...args: Parameters<UploadSessions['Service']['commit']>) =>
  UploadSessions.use((sessions) => sessions.commit(...args));
const cancelUpload = (...args: Parameters<UploadSessions['Service']['cancel']>) =>
  UploadSessions.use((sessions) => sessions.cancel(...args));

/**
 * Services for a different env (a spied bucket) inside a test that runs on the shared layer. Layers
 * are memoized per fiber, so the store layers would be reused from the shared layer unless this one
 * is fresh.
 */
const otherEnv = (env: Env): Layer.Layer<DockerServices> => Layer.fresh(makeDockerLayer(env));

/**
 * Decodes stored `r2_chunks_json` entries.
 */
const decodeUploadChunks = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        key: Schema.String,
        offset: Schema.Number,
        size: Schema.Number,
      }),
    ),
  ),
);

/**
 * Yields one macrotask turn without a fixed timer.
 */
function nextTurn(): Promise<void> {
  return new Promise<void>((resolve) => {
    const channel = new MessageChannel();
    channel.port1.addEventListener(
      'message',
      () => {
        resolve();
      },
      { once: true },
    );
    channel.port1.start();
    channel.port2.postMessage(undefined);
  });
}

/**
 * Builds a single-chunk stream of `bytes` zero bytes.
 */
function bodyOfLength(bytes: number): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes));
      controller.close();
    },
  });
}

/**
 * Awaits a promise as an Effect, so assertions on R2 and D1 read inline.
 */
const later = <A>(run: () => PromiseLike<A>) => Effect.promise(run);

layer(makeDockerLayer(testEnv))('docker upload storage', (it) => {
  beforeAll(applyDockerTestMigrations);

  it.effect(
    'persists upload chunks to temporary R2 storage and verifies the final sha256 digest',
    () =>
      Effect.gen(function* () {
        const upload = yield* startUpload('team/storage-upload', null);
        const first = new TextEncoder().encode('storage ');
        const second = new TextEncoder().encode('verification');
        const fullBytes = new TextEncoder().encode('storage verification');
        const digest = yield* digestBytes(fullBytes);

        expect(yield* appendUploadChunk(upload, first)).toBe(first.byteLength);
        yield* later(async () => {
          await expect(testEnv.BUCKET.get(upload.r2_key)).resolves.toBeNull();
          await expect(
            testEnv.DB.prepare('SELECT r2_chunks_json FROM docker_uploads WHERE id = ?')
              .bind(upload.id)
              .first<{ r2_chunks_json: string }>()
              .then((row) => decodeUploadChunks(row?.r2_chunks_json ?? '[]'))
              .then((chunks) =>
                testEnv.BUCKET.get(chunks[0]?.key ?? '').then((object) => object?.text()),
              ),
          ).resolves.toBe('storage ');
        });

        const committed = yield* commitUpload(
          { ...upload, byte_offset: first.byteLength },
          digest,
          second,
        );
        expect(committed).toEqual({ digest, size: fullBytes.byteLength });
        yield* later(async () => {
          await expect(testEnv.BUCKET.get(upload.r2_key)).resolves.toBeNull();
          await expect(
            testEnv.DB.prepare('SELECT r2_key FROM docker_blobs WHERE digest = ?')
              .bind(digest)
              .first<{ r2_key: string }>()
              .then((row) => testEnv.BUCKET.get(row?.r2_key ?? ''))
              .then((object) => object?.text()),
          ).resolves.toBe('storage verification');
          await expect(
            testEnv.DB.prepare(
              'SELECT status, committed_blob_digest FROM docker_uploads WHERE id = ?',
            )
              .bind(upload.id)
              .first(),
          ).resolves.toMatchObject({ status: 'committed', committed_blob_digest: digest });
        });
      }),
  );

  it.effect('commits once more under a new key when the cleanup retired the first attempt', () =>
    Effect.gen(function* () {
      const upload = yield* startUpload('team/storage-retired-commit', null);
      const bytes = new TextEncoder().encode('retired first attempt');
      const digest = yield* digestBytes(bytes);
      const prefix = dockerBlobKey(digest, '');
      const claimed: Array<string> = [];
      // The cleanup claims the first attempt's object between its put and its record batch.
      const racing = beforeD1Statement(
        testEnv,
        (query) => query.includes('INSERT INTO docker_object_publication_guards'),
        async () => {
          if (claimed.length > 0) {
            return;
          }

          const rows = await testEnv.DB.prepare(
            'UPDATE docker_object_deletions SET claimed_at = 1 WHERE substr(object_key, 1, ?) = ? RETURNING object_key',
          )
            .bind(prefix.length, prefix)
            .all<{ object_key: string }>();
          claimed.push(...rows.results.map((row) => row.object_key));
        },
      );
      const committed = yield* commitUpload(upload, digest, bytes).pipe(
        Effect.provide(otherEnv({ ...testEnv, DB: racing.DB })),
      );
      expect(committed).toEqual({ digest, size: bytes.byteLength });
      expect(claimed).toHaveLength(1);
      yield* later(async () => {
        const row = await testEnv.DB.prepare('SELECT r2_key FROM docker_blobs WHERE digest = ?')
          .bind(digest)
          .first<{ r2_key: string }>();
        expect(row?.r2_key).not.toBe(claimed[0]);
        await expect(
          testEnv.BUCKET.get(row?.r2_key ?? '').then((object) => object?.text()),
        ).resolves.toBe('retired first attempt');
        // The retired attempt's object is gone; its claimed row waits for the cleanup.
        await expect(testEnv.BUCKET.head(claimed[0] ?? '')).resolves.toBeNull();
        await expect(
          testEnv.DB.prepare('SELECT status FROM docker_uploads WHERE id = ?')
            .bind(upload.id)
            .first(),
        ).resolves.toEqual({ status: 'committed' });
      });
    }),
  );

  for (const [existing, description] of [
    [false, 'a newly written digest'],
    [true, 'an existing digest'],
  ] as const) {
    it.effect(`leaves ${description} unlinked when cancellation wins publication`, () =>
      Effect.gen(function* () {
        const repository = `team/commit-cancel-${existing}`;
        const bytes = new TextEncoder().encode(`cancelled commit ${existing}`);
        const digest = yield* digestBytes(bytes);
        if (existing) {
          const source = yield* startUpload('team/commit-cancel-source', null);
          yield* commitUpload(source, digest, bytes);
        }

        const upload = yield* startUpload(repository, null);
        const cancelled = beforeD1Statement(
          testEnv,
          (query) => query.includes('INSERT OR IGNORE INTO docker_repository_blobs'),
          () => runDocker(testEnv, cancelUpload(upload)),
        );
        const error = yield* commitUpload(upload, digest, bytes).pipe(
          Effect.provide(otherEnv(cancelled)),
          Effect.flip,
        );
        expect(error).toBeInstanceOf(UploadConflictError);
        yield* later(async () => {
          const link = await testEnv.DB.prepare(
            'SELECT blob_digest FROM docker_repository_blobs WHERE repository_name = ?',
          )
            .bind(repository)
            .first();
          expect(link).toBeNull();
          const row = await testEnv.DB.prepare('SELECT status FROM docker_uploads WHERE id = ?')
            .bind(upload.id)
            .first();
          expect(row).toEqual({ status: 'cancelled' });
        });
        const recorded = yield* later(() =>
          testEnv.DB.prepare('SELECT r2_key FROM docker_blobs WHERE digest=?')
            .bind(digest)
            .first<{ r2_key: string }>(),
        );
        expect(recorded).not.toBeNull();
        if (recorded === null) {
          return;
        }

        const due = yield* d1TimePlus(2 * 86_400);
        yield* runDockerCleanup(due).pipe(
          Effect.provide(otherEnv({ ...testEnv, DOCKER_ENABLE_DELETE: 'false' })),
        );
        yield* later(async () => {
          const blob = await testEnv.DB.prepare('SELECT r2_key FROM docker_blobs WHERE digest=?')
            .bind(digest)
            .first();
          const object = await testEnv.BUCKET.head(recorded.r2_key);
          expect(blob !== null).toBe(existing);
          expect(object !== null).toBe(existing);
        });
      }),
    );
  }

  it.effect('fails a known-length chunk whose body aborts without an unhandled rejection', () =>
    Effect.gen(function* () {
      const upload = yield* startUpload('team/storage-abort', null);
      const aborted = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('partial'));
          controller.error(new Error('client disconnected'));
        },
      });
      const failure = yield* Effect.flip(
        appendUploadChunk(upload, aborted, 64).pipe(
          Effect.provide(
            otherEnv({ ...testEnv, BUCKET: bucketForInterruptedWrites(testEnv.BUCKET) }),
          ),
        ),
      );
      // Give a floating pipe rejection a turn to surface before the test ends.
      yield* later(nextTurn);
      const leftovers = yield* later(() =>
        testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
      );

      expect(failure).toMatchObject({ _tag: 'StorageError' });
      expect(leftovers.objects).toEqual([]);
    }),
  );

  it.effect(
    'deletes the chunks of a cancelled upload in batches within the R2 per-call limit',
    () =>
      Effect.gen(function* () {
        const upload = yield* startUpload('team/storage-cancel', null);
        const keys = Array.from(
          { length: 2500 },
          (_, index) => `${upload.r2_key}.chunks/${index + 1}-0`,
        );
        yield* later(() =>
          Promise.all(keys.slice(0, 5).map((key) => testEnv.BUCKET.put(key, 'x'))),
        );
        const chunks = keys.map((key) => ({ key, offset: 0, size: 1 }));
        // The chunk list comes from the row the cancel ends, not from the caller's copy.
        yield* later(() =>
          testEnv.DB.prepare('UPDATE docker_uploads SET r2_chunks_json = ? WHERE id = ?')
            .bind(JSON.stringify(chunks), upload.id)
            .run(),
        );
        const spy = spyOnR2(testEnv);
        yield* cancelUpload(upload).pipe(Effect.provide(otherEnv(spy.env)));

        // 2,500 chunks plus the session key: three calls, none above 1,000 keys.
        expect(spy.deleteCalls).toEqual([1000, 1000, 501]);
        yield* later(() =>
          expect(
            testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
          ).resolves.toMatchObject({ objects: [] }),
        );
      }),
  );

  it.effect('splits a streamed body into pieces at the same boundaries and keys as before', () =>
    Effect.gen(function* () {
      const upload = yield* startUpload('team/storage-pieces', null);
      const mebibyte = 1024 * 1024;
      // A piece is written once the buffer holds 16 MiB, checked after a whole
      // read chunk is added: two 9 MiB reads make an 18 MiB piece, and the last
      // 9 MiB read is flushed when the body ends.
      const size = yield* appendUploadChunk(upload, streamOf([9, 9, 9], mebibyte));
      expect(size).toBe(27 * mebibyte);
      const row = yield* later(() =>
        testEnv.DB.prepare('SELECT r2_chunks_json, byte_offset FROM docker_uploads WHERE id = ?')
          .bind(upload.id)
          .first<{ r2_chunks_json: string; byte_offset: number }>(),
      );
      // Each write gets a key of its own: `<index>-<offset>-<write id>`.
      const chunks = decodeUploadChunks(row?.r2_chunks_json ?? '[]');
      expect(chunks).toEqual([
        {
          key: expect.stringMatching(new RegExp(`^${upload.r2_key}\\.chunks/1-0-[0-9a-f-]+$`)),
          offset: 0,
          size: 18 * mebibyte,
        },
        {
          key: expect.stringMatching(
            new RegExp(`^${upload.r2_key}\\.chunks/2-${18 * mebibyte}-[0-9a-f-]+$`),
          ),
          offset: 18 * mebibyte,
          size: 9 * mebibyte,
        },
      ]);
      expect(row?.byte_offset).toBe(27 * mebibyte);
      const stored = yield* later(() =>
        testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
      );
      expect(stored.objects.map((object) => [object.key, object.size])).toEqual(
        chunks.map((chunk) => [chunk.key, chunk.size]),
      );
    }),
  );

  it.effect(
    'fails a streamed body over the cap with UploadTooLargeError and leaves no chunk objects',
    () =>
      Effect.gen(function* () {
        const upload = yield* startUpload('team/storage-cap', null);
        const mebibyte = 1024 * 1024;
        let cancelled = false;

        // The first 17 MiB piece is already in R2 when the third read crosses the cap.
        const failure = yield* Effect.flip(
          appendUploadChunk(
            upload,
            streamOf([17, 1, 2], mebibyte, () => (cancelled = true)),
            null,
            18 * mebibyte,
          ),
        );
        expect(failure).toBeInstanceOf(UploadTooLargeError);
        expect(cancelled).toBe(true);
        yield* later(async () => {
          await expect(
            testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
          ).resolves.toMatchObject({
            objects: [],
          });
          await expect(
            testEnv.DB.prepare('SELECT byte_offset FROM docker_uploads WHERE id = ?')
              .bind(upload.id)
              .first(),
          ).resolves.toEqual({ byte_offset: 0 });
        });
      }),
  );

  it.effect('removes the pieces already written when the streamed body fails mid-way', () =>
    Effect.gen(function* () {
      const upload = yield* startUpload('team/storage-stream-abort', null);
      const mebibyte = 1024 * 1024;
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) {
            controller.error(new Error('client disconnected'));
            return;
          }

          sent = true;
          controller.enqueue(new Uint8Array(17 * mebibyte));
        },
      });
      const failure = yield* Effect.flip(appendUploadChunk(upload, body));
      expect(failure).toMatchObject({ _tag: 'StorageError', operation: 'readUploadBody' });
      yield* later(() =>
        expect(testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` })).resolves.toMatchObject({
          objects: [],
        }),
      );
    }),
  );

  it.effect('fails a commit with StorageError, not a defect, when a chunk object is missing', () =>
    Effect.gen(function* () {
      const upload = yield* startUpload('team/storage-missing', null);
      const first = new TextEncoder().encode('first chunk ');
      const second = new TextEncoder().encode('second chunk');
      const digest = yield* digestBytes(new TextEncoder().encode('first chunk second chunk'));
      yield* appendUploadChunk(upload, first);
      const afterFirst = yield* getUpload('team/storage-missing', upload.id);
      yield* appendUploadChunk(afterFirst ?? upload, second);
      const current = yield* getUpload('team/storage-missing', upload.id);
      const chunks = decodeUploadChunks(current?.r2_chunks_json ?? '[]');
      expect(chunks).toHaveLength(2);
      yield* later(() => testEnv.BUCKET.delete(chunks[1]?.key ?? ''));

      // A defect would fail the test effect here instead of surfacing as the typed error.
      const failure = yield* Effect.flip(
        commitUpload(current ?? upload, digest, new Uint8Array(), 0).pipe(
          Effect.provide(
            otherEnv({ ...testEnv, BUCKET: bucketForInterruptedWrites(testEnv.BUCKET) }),
          ),
        ),
      );
      expect(failure).toMatchObject({ _tag: 'StorageError' });
      yield* later(() => expect(blobObjectCount(digest)).resolves.toBe(0));
    }),
  );

  it.effect(
    'ends the session and records the attempt when the committed bytes do not match the digest',
    () =>
      Effect.gen(function* () {
        const upload = yield* startUpload('team/storage-mismatch', null);
        const wrong = yield* digestBytes(new TextEncoder().encode('not what was uploaded'));
        const offset = yield* appendUploadChunk(upload, new TextEncoder().encode('uploaded bytes'));
        const failure = yield* Effect.flip(
          commitUpload({ ...upload, byte_offset: offset }, wrong, new Uint8Array(), 0),
        );
        expect(failure).toBeInstanceOf(BlobDigestMismatch);
        yield* later(async () => {
          await expect(
            testEnv.DB.prepare('SELECT status, error_code FROM docker_uploads WHERE id = ?')
              .bind(upload.id)
              .first(),
          ).resolves.toEqual({ status: 'failed', error_code: 'DIGEST_INVALID' });
          await expect(
            testEnv.DB.prepare(
              'SELECT status, error_code FROM docker_push_attempts WHERE upload_id = ?',
            )
              .bind(upload.id)
              .first(),
          ).resolves.toEqual({ status: 'failed', error_code: 'DIGEST_INVALID' });
          await expect(
            testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
          ).resolves.toMatchObject({
            objects: [],
          });
        });
      }),
  );

  it.effect('rejects a stale append, keeps the winner, and removes only the loser objects', () =>
    Effect.gen(function* () {
      const upload = yield* startUpload('team/storage-race', null);
      const winner = new TextEncoder().encode('winner');
      const loser = new TextEncoder().encode('loser!');

      // Both requests read the session at offset zero; the first publishes.
      expect(yield* appendUploadChunk(upload, winner)).toBe(winner.byteLength);
      const failure = yield* Effect.flip(appendUploadChunk(upload, loser));
      expect(failure).toBeInstanceOf(UploadConflictError);
      const row = yield* later(() =>
        testEnv.DB.prepare('SELECT byte_offset, r2_chunks_json FROM docker_uploads WHERE id = ?')
          .bind(upload.id)
          .first<{ byte_offset: number; r2_chunks_json: string }>(),
      );
      expect(row?.byte_offset).toBe(winner.byteLength);
      const chunks = decodeUploadChunks(row?.r2_chunks_json ?? '[]');
      expect(chunks).toHaveLength(1);
      const stored = yield* later(() =>
        testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
      );
      expect(stored.objects.map((object) => object.key)).toEqual([chunks[0]?.key]);
      yield* later(() =>
        expect(
          testEnv.BUCKET.get(chunks[0]?.key ?? '').then((object) => object?.text()),
        ).resolves.toBe('winner'),
      );
    }),
  );

  it.effect('does not bring a cancelled session back when a slow append finishes', () =>
    Effect.gen(function* () {
      const upload = yield* startUpload('team/storage-resurrect', null);
      yield* cancelUpload(upload);
      const failure = yield* Effect.flip(
        appendUploadChunk(upload, new TextEncoder().encode('late')),
      );
      expect(failure).toBeInstanceOf(UploadConflictError);
      yield* later(async () => {
        await expect(
          testEnv.DB.prepare('SELECT status, byte_offset FROM docker_uploads WHERE id = ?')
            .bind(upload.id)
            .first(),
        ).resolves.toEqual({ status: 'cancelled', byte_offset: 0 });
        await expect(
          testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
        ).resolves.toMatchObject({
          objects: [],
        });
      });
    }),
  );

  it.effect('removes the chunk objects a request wrote when publishing them fails', () =>
    Effect.gen(function* () {
      const upload = yield* startUpload('team/storage-publish-fails', null);
      const db = overrideD1(testEnv.DB, {
        prepare: (sql: string) => {
          if (sql.includes("SET status = 'receiving'")) {
            throw new Error('injected D1 failure');
          }

          return testEnv.DB.prepare(sql);
        },
      });
      const failure = yield* Effect.flip(
        appendUploadChunk(upload, new TextEncoder().encode('orphan?')),
      ).pipe(Effect.provide(otherEnv({ ...testEnv, DB: db })));
      expect(failure).toMatchObject({ _tag: 'DatabaseError' });
      // A D1 error may come after the update committed, so the request deletes
      // nothing: the object and the write marker stay until the session ends.
      const leftovers = yield* later(() =>
        testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
      );
      expect(leftovers.objects).toHaveLength(1);
      yield* later(() => expect(writeMarkers(upload.id)).resolves.toHaveLength(1));
      const current = yield* getUpload(upload.repository_name, upload.id);
      expect(current?.byte_offset).toBe(0);
      yield* cancelUpload(current ?? upload);
      yield* runDockerCleanup();
      yield* later(() =>
        expect(testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` })).resolves.toMatchObject({
          objects: [],
        }),
      );
    }),
  );

  it.effect('keeps a recorded chunk when D1 commits the append but loses its reply', () =>
    Effect.gen(function* () {
      const upload = yield* startUpload('team/storage-lost-reply', null);
      yield* later(() =>
        testEnv.DB.prepare(
          'UPDATE docker_uploads SET expires_at = unixepoch() + 86400 WHERE id = ?',
        )
          .bind(upload.id)
          .run(),
      );
      const bytes = new TextEncoder().encode('durable');
      const lostReply = afterD1Statement(
        testEnv,
        (query) => query.includes("SET status = 'receiving'"),
        () => {
          throw new Error('committed UPDATE, reply lost');
        },
      );
      const failure = yield* Effect.flip(appendUploadChunk(upload, bytes)).pipe(
        Effect.provide(otherEnv(lostReply)),
      );
      expect(failure).toMatchObject({ _tag: 'DatabaseError' });
      const current = yield* getUpload(upload.repository_name, upload.id);
      expect(current?.byte_offset).toBe(bytes.byteLength);
      const objects = yield* later(() =>
        testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
      );
      expect(objects.objects).toHaveLength(1);
      // A scheduled sweep must not mistake a durable active chunk for an orphan.
      const clock = yield* later(() =>
        testEnv.DB.prepare('SELECT unixepoch() + 3601 AS time').first<{ time: number }>(),
      );
      yield* runDockerCleanup(clock?.time ?? 0);
      const digest = yield* digestBytes(bytes);
      expect(yield* commitUpload(current ?? upload, digest, new Uint8Array(), 0)).toEqual({
        digest,
        size: bytes.byteLength,
      });
    }),
  );

  it.effect('keeps durable cleanup intent when both the append reply and reconciliation fail', () =>
    Effect.gen(function* () {
      const upload = yield* startUpload('team/storage-reconcile-fails', null);
      const broken = afterD1Statement(
        testEnv,
        (query) =>
          query.includes("SET status = 'receiving'") ||
          query.includes('SELECT r2_chunks_json FROM docker_uploads WHERE id = ?'),
        () => {
          throw new Error('reply unavailable');
        },
      );
      const failure = yield* Effect.flip(
        appendUploadChunk(upload, new TextEncoder().encode('safe')),
      ).pipe(Effect.provide(otherEnv(broken)));
      expect(failure).toMatchObject({ _tag: 'DatabaseError' });
      const objects = yield* later(() =>
        testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
      );
      expect(objects.objects).toHaveLength(1);
      // The batch committed without a reply: it recorded the chunk in the session
      // row (which the sweep at the end of the session deletes) and, in the same
      // transaction, took the request's write marker off the queue.
      const current = yield* getUpload(upload.repository_name, upload.id);
      expect(decodeUploadChunks(current?.r2_chunks_json ?? '[]')).toEqual([
        expect.objectContaining({ key: objects.objects[0]?.key }),
      ]);
      yield* later(() => expect(writeMarkers(upload.id)).resolves.toEqual([]));
      const digest = yield* digestBytes(new TextEncoder().encode('safe'));
      expect(yield* commitUpload(upload, digest, new Uint8Array(), 0)).toEqual({ digest, size: 4 });
    }),
  );

  it.effect(
    'retains a pre-write intent if the writer is interrupted after R2 stores the chunk',
    () =>
      Effect.gen(function* () {
        const upload = yield* startUpload('team/storage-interrupted-intent', null);
        let notifyStored: (() => void) | undefined;
        const chunkStored = new Promise<void>((resolve) => {
          notifyStored = resolve;
        });
        yield* later(() =>
          testEnv.DB.prepare(
            'UPDATE docker_uploads SET expires_at = unixepoch() + 86400 WHERE id = ?',
          )
            .bind(upload.id)
            .run(),
        );
        const bucket = overrideR2(testEnv.BUCKET, {
          put: async (key, value) => {
            await testEnv.BUCKET.put(key, value);
            notifyStored?.();
            // Hold the successful R2 reply while the request fiber is interrupted.
            return new Promise<never>(() => {});
          },
          delete: () => Promise.reject(new Error('cleanup unavailable')),
        });
        const writer = yield* appendUploadChunk(upload, new TextEncoder().encode('stray')).pipe(
          Effect.provide(otherEnv({ ...testEnv, BUCKET: bucket })),
          Effect.forkChild,
        );
        yield* later(() => chunkStored);
        yield* Fiber.interrupt(writer);
        const current = yield* getUpload(upload.repository_name, upload.id);
        expect(current?.byte_offset).toBe(0);
        yield* later(() => expect(writeMarkers(upload.id)).resolves.toHaveLength(1));
        // A cleanup past the grace keeps the orphan and its marker while the session is active.
        yield* runDockerCleanup(yield* afterGraceOfD1());
        const kept = yield* later(() =>
          testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
        );
        expect(kept.objects).toHaveLength(1);
        yield* later(() => expect(writeMarkers(upload.id)).resolves.toHaveLength(1));
        // The session's end sweeps its prefix, which removes the orphan.
        yield* cancelUpload(current ?? upload);
        yield* runDockerCleanup();
        const objects = yield* later(() =>
          testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
        );
        expect(objects.objects).toEqual([]);
      }),
  );

  it.effect(
    'sweeps an ended session again when an interrupted writer stored a chunk after its cleanup',
    () =>
      Effect.gen(function* () {
        const upload = yield* startUpload('team/storage-late-orphan', null);
        let releasePut: (() => void) | undefined;
        const putReleased = new Promise<void>((resolve) => {
          releasePut = resolve;
        });
        let notifyPutStarted: (() => void) | undefined;
        const putStarted = new Promise<void>((resolve) => {
          notifyPutStarted = resolve;
        });
        let notifyStored: (() => void) | undefined;
        const chunkStored = new Promise<void>((resolve) => {
          notifyStored = resolve;
        });
        const bucket = overrideR2(testEnv.BUCKET, {
          put: async (key, value) => {
            notifyPutStarted?.();
            await putReleased;
            await testEnv.BUCKET.put(key, value);
            notifyStored?.();
            return new Promise<never>(() => {});
          },
          delete: () => Promise.reject(new Error('cleanup unavailable')),
        });
        const writer = yield* appendUploadChunk(upload, new TextEncoder().encode('late')).pipe(
          Effect.provide(otherEnv({ ...testEnv, BUCKET: bucket })),
          Effect.forkChild,
        );
        yield* later(() => putStarted);
        // The session ends and its own cleanup finds an empty prefix and clears the flag.
        yield* cancelUpload(upload);
        const flag = () =>
          testEnv.DB.prepare('SELECT cleanup_pending FROM docker_uploads WHERE id = ?')
            .bind(upload.id)
            .first();
        yield* later(() => expect(flag()).resolves.toEqual({ cleanup_pending: 0 }));
        // Only then does the writer's object land, and the writer dies without removing it.
        releasePut?.();
        yield* later(() => chunkStored);
        yield* Fiber.interrupt(writer);
        const listChunks = () => testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` });
        yield* later(() =>
          expect(listChunks().then((listed) => listed.objects.length)).resolves.toBe(1),
        );

        // Within the grace the marker waits; past it, the marker flags the ended
        // session and the next run sweeps the prefix.
        yield* runDockerCleanup();
        yield* later(() => expect(writeMarkers(upload.id)).resolves.toHaveLength(1));
        const due = yield* afterGraceOfD1();
        yield* runDockerCleanup(due);
        yield* later(async () => {
          await expect(writeMarkers(upload.id)).resolves.toEqual([]);
          await expect(flag()).resolves.toEqual({ cleanup_pending: 1 });
        });
        yield* runDockerCleanup(due);
        yield* later(async () => {
          await expect(listChunks()).resolves.toMatchObject({ objects: [] });
          await expect(flag()).resolves.toEqual({ cleanup_pending: 0 });
        });
      }),
  );

  it.effect.each(['interruption', 'lost reply'] as const)(
    'retains an overdue marker through a cancelled writer with %s after both sweeps',
    (mode) =>
      Effect.gen(function* () {
        const upload = yield* startUpload(`team/storage-round3-${mode.replace(' ', '-')}`, null);
        let releasePut: (() => void) | undefined;
        const released = new Promise<void>((resolve) => {
          releasePut = resolve;
        });
        let notifyPending: (() => void) | undefined;
        const pending = new Promise<void>((resolve) => {
          notifyPending = resolve;
        });
        let notifyStored: (() => void) | undefined;
        const stored = new Promise<void>((resolve) => {
          notifyStored = resolve;
        });
        let puts = 0;
        const bucket = overrideR2(testEnv.BUCKET, {
          put: async (key, value) => {
            puts += 1;
            if (puts === 1) {
              return testEnv.BUCKET.put(key, value);
            }

            notifyPending?.();
            await released;
            await testEnv.BUCKET.put(key, value);
            notifyStored?.();
            if (mode === 'lost reply') {
              throw new Error('R2 stored the piece but lost its reply');
            }

            return new Promise<never>(() => {});
          },
        });
        const writer = yield* appendUploadChunk(upload, streamOf([16, 1], 1024 * 1024)).pipe(
          Effect.provide(otherEnv({ ...testEnv, BUCKET: bucket })),
          Effect.forkChild,
        );
        yield* later(() => pending);
        // The old one-hour grace is overdue while the second piece is still pending.
        yield* later(() =>
          testEnv.DB.prepare(
            'UPDATE docker_object_deletions SET created_at = unixepoch() - 3601 WHERE upload_id = ?',
          )
            .bind(upload.id)
            .run(),
        );
        yield* cancelUpload(upload);
        const now = yield* later(() =>
          testEnv.DB.prepare('SELECT unixepoch() AS time').first<{ time: number }>(),
        );
        yield* runDockerCleanup(now?.time ?? 0);
        yield* runDockerCleanup(now?.time ?? 0);
        const flag = () =>
          testEnv.DB.prepare('SELECT cleanup_pending FROM docker_uploads WHERE id = ?')
            .bind(upload.id)
            .first();
        yield* later(() => expect(flag()).resolves.toEqual({ cleanup_pending: 0 }));
        // An interrupted writer can finish cleanup before its pending R2 call stores anything.
        if (mode === 'interruption') {
          yield* Fiber.interrupt(writer);
        }

        // Only after cancellation, marker draining and a second sweep does the piece land.
        releasePut?.();
        yield* later(() => stored);
        if (mode === 'lost reply') {
          const failure = yield* Effect.flip(Fiber.join(writer));
          expect(failure).toMatchObject({ _tag: 'StorageError' });
        }

        const retainedMarkers = yield* later(() => writeMarkers(upload.id));
        const due = yield* afterGraceOfD1();
        yield* runDockerCleanup(due);
        yield* runDockerCleanup(due);
        yield* later(async () => {
          await expect(
            testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
          ).resolves.toMatchObject({
            objects: [],
          });
          await expect(writeMarkers(upload.id)).resolves.toEqual([]);
          await expect(flag()).resolves.toEqual({ cleanup_pending: 0 });
        });
        expect(retainedMarkers).toHaveLength(1);
      }),
  );

  it.effect('deletes the attempted streamed piece when R2 stores it but loses its reply', () =>
    Effect.gen(function* () {
      const upload = yield* startUpload('team/storage-round3-attempted', null);
      const bucket = overrideR2(testEnv.BUCKET, {
        put: async (key, value) => {
          await testEnv.BUCKET.put(key, value);
          throw new Error('R2 reply lost');
        },
      });
      const failure = yield* Effect.flip(appendUploadChunk(upload, streamOf([1], 1))).pipe(
        Effect.provide(otherEnv({ ...testEnv, BUCKET: bucket })),
      );
      expect(failure).toMatchObject({ _tag: 'StorageError' });
      yield* later(() =>
        expect(testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` })).resolves.toMatchObject({
          objects: [],
        }),
      );
    }),
  );

  it.effect.each(['known length', 'streamed'] as const)(
    'checks the deadline immediately before a %s R2 put',
    (mode) =>
      Effect.gen(function* () {
        const upload = yield* startUpload(
          `team/storage-round3-before-put-${mode.replace(' ', '-')}`,
          null,
        );
        let clockMillis = 0;
        const clock = yield* Clock.Clock;
        const observed = afterD1Statement(
          testEnv,
          (query) => query.includes('INSERT INTO docker_object_deletions'),
          () => {
            clockMillis = MAX_UPLOAD_WRITER_SECONDS * 1000;
          },
        );
        const spy = spyOnR2(observed);
        const bytes = new Uint8Array([1]);
        const failure = yield* Effect.flip(
          appendUploadChunk(upload, mode === 'streamed' ? streamOf([1], 1) : bytes),
        ).pipe(
          Effect.provide(otherEnv(spy.env)),
          Effect.provideService(Clock.Clock, {
            currentTimeMillis: Effect.sync(() => clockMillis),
            currentTimeMillisUnsafe: () => clockMillis,
            currentTimeNanos: Effect.sync(() => BigInt(clockMillis) * 1_000_000n),
            currentTimeNanosUnsafe: () => BigInt(clockMillis) * 1_000_000n,
            monotonicTimeNanos: clock.monotonicTimeNanos,
            monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
            sleep: (duration) => clock.sleep(duration),
          }),
        );
        expect(failure).toMatchObject({ _tag: 'UploadWriterExpiredError' });
        expect(spy.putKeys).toEqual([]);
        yield* later(() =>
          expect(
            testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
          ).resolves.toMatchObject({ objects: [] }),
        );
      }),
  );

  it.effect('stops a writer at its deadline without writing a later body piece', () =>
    Effect.gen(function* () {
      const upload = yield* startUpload('team/storage-round3-deadline', null);
      let notifyFirst: (() => void) | undefined;
      const first = new Promise<void>((resolve) => {
        notifyFirst = resolve;
      });
      let releaseBody: (() => void) | undefined;
      const released = new Promise<void>((resolve) => {
        releaseBody = resolve;
      });
      let cancelled = false;
      let reads = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          reads += 1;
          if (reads === 1) {
            controller.enqueue(new Uint8Array(16 * 1024 * 1024));
            return;
          }

          await released;
          if (cancelled) {
            return;
          }

          controller.enqueue(new Uint8Array([1]));
          controller.close();
        },
        cancel() {
          cancelled = true;
        },
      });
      let puts = 0;
      const bucket = overrideR2(testEnv.BUCKET, {
        put: async (key, value) => {
          puts += 1;
          const result = await testEnv.BUCKET.put(key, value);
          notifyFirst?.();
          return result;
        },
      });
      const writer = yield* appendUploadChunk(upload, body).pipe(
        Effect.uninterruptible,
        Effect.provide(otherEnv({ ...testEnv, BUCKET: bucket })),
        Effect.forkChild,
      );
      yield* later(() => first);
      yield* TestClock.adjust(`${MAX_UPLOAD_WRITER_SECONDS} seconds`);
      const failure = yield* Effect.flip(Fiber.join(writer));
      releaseBody?.();
      expect(failure).toMatchObject({ _tag: 'UploadWriterExpiredError' });
      expect(puts).toBe(1);
      expect(cancelled).toBe(true);
      yield* later(() =>
        expect(testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` })).resolves.toMatchObject({
          objects: [],
        }),
      );
    }),
  );

  it.effect(
    'stops a known-length writer at its deadline while its body never sends the rest',
    () =>
      Effect.gen(function* () {
        const upload = yield* startUpload('team/storage-round3-known-deadline', null);
        let cancelled = false;
        let reads = 0;
        let notifyWaiting: (() => void) | undefined;
        const waitingOnClient = new Promise<void>((resolve) => {
          notifyWaiting = resolve;
        });
        // Delivers 1 MiB of a declared 2 MiB, then waits on the client for ever.
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            reads += 1;
            if (reads === 1) {
              controller.enqueue(new Uint8Array(1024 * 1024));
              return Promise.resolve();
            }

            notifyWaiting?.();
            return new Promise<void>(() => {});
          },
          cancel() {
            cancelled = true;
          },
        });
        let notifyPut: (() => void) | undefined;
        const putStarted = new Promise<void>((resolve) => {
          notifyPut = resolve;
        });
        let putSettled: Promise<string> | undefined;
        const bucket = overrideR2(testEnv.BUCKET, {
          put: (key, value) => {
            const put = bucketForInterruptedWrites(testEnv.BUCKET).put(key, value);
            putSettled = put.then(
              () => 'resolved',
              () => 'rejected',
            );
            notifyPut?.();
            return put;
          },
        });
        // The writer deadline must work even when its caller masks interruption.
        const writer = yield* appendUploadChunk(upload, body, 2 * 1024 * 1024).pipe(
          Effect.uninterruptible,
          Effect.provide(otherEnv({ ...testEnv, BUCKET: bucket })),
          Effect.forkChild,
        );
        yield* later(() => putStarted);
        // Let the first megabyte reach R2's side, so the pump waits on the client.
        yield* later(() => waitingOnClient);
        // A slow client keeps writing for five hours (a 5 GiB body at 2 Mbit/s needs six).
        yield* TestClock.adjust('5 hours');
        yield* later(nextTurn);
        expect(writer.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(`${MAX_UPLOAD_WRITER_SECONDS - 5 * 60 * 60} seconds`);

        const failure = yield* Effect.flip(Fiber.join(writer));
        expect(failure).toMatchObject({ _tag: 'UploadWriterExpiredError' });
        expect(cancelled).toBe(true);
        yield* later(() => expect(putSettled).resolves.toBe('rejected'));
        yield* later(() =>
          expect(
            testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
          ).resolves.toMatchObject({ objects: [] }),
        );
        const current = yield* getUpload(upload.repository_name, upload.id);
        expect(current?.byte_offset).toBe(0);
        yield* later(() => expect(writeMarkers(upload.id)).resolves.toHaveLength(1));
      }),
    10_000,
  );

  it.effect(
    'keeps every piece of a streamed PATCH that is still running when a cleanup passes the grace',
    () =>
      Effect.gen(function* () {
        const upload = yield* startUpload('team/storage-long-patch', null);
        yield* later(() =>
          testEnv.DB.prepare(
            'UPDATE docker_uploads SET expires_at = unixepoch() + 86400 WHERE id = ?',
          )
            .bind(upload.id)
            .run(),
        );
        const mebibyte = 1024 * 1024;
        let puts = 0;
        let swept = false;
        // More than an hour passes between two pieces of one PATCH (a slow client
        // pushing a large layer), and the hourly cleanup runs in between.
        const bucket = overrideR2(testEnv.BUCKET, {
          put: async (key, value) => {
            const stored = await testEnv.BUCKET.put(key, value);
            puts += 1;
            if (puts === 1) {
              // Past the writer lifetime plus the grace, so the marker is due,
              // twice: a marker drained in the first run would be swept in the second.
              const due = await runDocker(testEnv, afterGraceOfD1());
              await runDocker(testEnv, runDockerCleanup(due));
              await runDocker(testEnv, runDockerCleanup(due));
              swept = true;
            }

            return stored;
          },
        });
        const size = yield* appendUploadChunk(upload, streamOf([17, 17], mebibyte)).pipe(
          Effect.provide(otherEnv({ ...testEnv, BUCKET: bucket })),
        );

        expect(swept).toBe(true);
        expect(size).toBe(34 * mebibyte);
        const listed = yield* later(() =>
          testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
        );
        expect(listed.objects).toHaveLength(2);
        const bytes = new Uint8Array(34 * mebibyte);
        bytes.fill(1, 0, 17 * mebibyte);
        bytes.fill(2, 17 * mebibyte);
        const digest = yield* digestBytes(bytes);
        const current = yield* getUpload(upload.repository_name, upload.id);
        expect(yield* commitUpload(current ?? upload, digest, new Uint8Array(), 0)).toEqual({
          digest,
          size: 34 * mebibyte,
        });
      }),
    60_000,
  );

  it.effect(
    'queues one write marker per request and removes it in the batch that records the chunks',
    () =>
      Effect.gen(function* () {
        const upload = yield* startUpload('team/storage-one-marker', null);
        const mebibyte = 1024 * 1024;
        let markers = 0;
        const statements = countD1Statements(
          afterD1Statement(
            testEnv,
            (query) => query.includes('INSERT INTO docker_object_deletions'),
            () => {
              markers += 1;
            },
          ),
        );
        // Four 16 MiB pieces in one streamed PATCH, then a known-length PATCH.
        const streamed = yield* appendUploadChunk(
          upload,
          streamOf([16, 16, 16, 16], mebibyte),
        ).pipe(Effect.provide(otherEnv(statements.env)));
        expect(markers).toBe(1);
        const streamedStatements = statements.statements();
        const current = yield* getUpload(upload.repository_name, upload.id);
        yield* appendUploadChunk(current ?? upload, new TextEncoder().encode('tail')).pipe(
          Effect.provide(otherEnv(statements.env)),
        );

        expect(streamed).toBe(64 * mebibyte);
        expect(markers).toBe(2);
        // D1 work per request does not grow with the body: the marker plus one
        // batch of two statements, for four pieces as for one.
        expect(streamedStatements).toBe(3);
        expect(statements.statements() - streamedStatements).toBe(3);
        // Both requests recorded their chunks, so no queue row is left behind.
        yield* later(() => expect(writeMarkers(upload.id)).resolves.toEqual([]));
        const objects = yield* later(() =>
          testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
        );
        expect(objects.objects).toHaveLength(5);
      }),
    60_000,
  );

  it.effect.each(['cancel', 'commit', 'scheduled'] as const)(
    'keeps newly registered cleanup work during a %s sweep',
    (mode) =>
      Effect.gen(function* () {
        const upload = yield* startUpload(`team/storage-generation-${mode}`, null);
        if (mode === 'scheduled') {
          const failedDelete = spyOnR2(testEnv, { failDelete: () => true });
          yield* cancelUpload(upload).pipe(Effect.provide(otherEnv(failedDelete.env)));
        }

        let interleaved = false;
        const failedDelete = spyOnR2(testEnv, { failDelete: () => true });
        const bucket = overrideR2(testEnv.BUCKET, {
          list: async (options) => {
            const page = await testEnv.BUCKET.list(options);
            if (!interleaved && options?.prefix === `${upload.r2_key}.chunks/`) {
              interleaved = true;
              // The empty listing is already captured. A delayed PATCH writes,
              // loses the conditional append, fails deletion, and registers a retry.
              await runDocker(
                failedDelete.env,
                Effect.flip(appendUploadChunk(upload, new TextEncoder().encode('late'))),
              );
            }

            return page;
          },
        });
        const env: Env = { ...testEnv, BUCKET: bucket };
        if (mode === 'cancel') {
          yield* cancelUpload(upload).pipe(Effect.provide(otherEnv(env)));
        } else if (mode === 'commit') {
          const digest = yield* digestBytes(new Uint8Array());
          yield* commitUpload(upload, digest, new Uint8Array(), 0).pipe(
            Effect.provide(otherEnv(env)),
          );
        } else {
          yield* runDockerCleanup().pipe(Effect.provide(otherEnv(env)));
        }

        expect(interleaved).toBe(true);
        const flag = yield* later(() =>
          testEnv.DB.prepare('SELECT cleanup_pending FROM docker_uploads WHERE id = ?')
            .bind(upload.id)
            .first(),
        );
        expect(flag).toEqual({ cleanup_pending: 1 });
        const before = yield* later(() =>
          testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
        );
        expect(before.objects).toHaveLength(1);
        yield* runDockerCleanup();
        const after = yield* later(() =>
          testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
        );
        expect(after.objects).toEqual([]);
      }),
  );

  it.effect(
    'fails a body that does not match the Content-Range it was sent with and leaves the offset alone',
    () =>
      Effect.gen(function* () {
        const upload = yield* startUpload('team/storage-range-length', null);
        // Content-Range: 0-9 without a Content-Length announces ten bytes.
        const short = yield* Effect.flip(
          appendUploadChunk(upload, bodyOfLength(3), null, Number.POSITIVE_INFINITY, 10),
        );
        const long = yield* Effect.flip(
          appendUploadChunk(upload, bodyOfLength(30), null, Number.POSITIVE_INFINITY, 10),
        );
        const exact = yield* appendUploadChunk(
          upload,
          bodyOfLength(10),
          null,
          Number.POSITIVE_INFINITY,
          10,
        );

        expect(short).toBeInstanceOf(UploadBodyLengthError);
        expect(long).toBeInstanceOf(UploadBodyLengthError);
        expect(exact).toBe(10);
        const stored = yield* later(() =>
          testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
        );
        expect(stored.objects).toHaveLength(1);
      }),
  );

  it.effect(
    'commits successfully when deleting the temporary objects fails, and leaves them to the cleanup',
    () =>
      Effect.gen(function* () {
        const upload = yield* startUpload('team/storage-commit-cleanup', null);
        const bytes = new TextEncoder().encode('commit then cleanup');
        const digest = yield* digestBytes(bytes);
        yield* appendUploadChunk(upload, bytes);
        const spy = spyOnR2(testEnv, {
          failDelete: (keys) => keys.some((key) => key.startsWith('docker/uploads/')),
        });
        const committed = yield* commitUpload(
          { ...upload, byte_offset: bytes.byteLength },
          digest,
          new Uint8Array(),
          0,
        ).pipe(Effect.provide(otherEnv(spy.env)));
        expect(committed).toEqual({ digest, size: bytes.byteLength });
        const row = yield* later(() =>
          testEnv.DB.prepare('SELECT status, cleanup_pending FROM docker_uploads WHERE id = ?')
            .bind(upload.id)
            .first(),
        );
        expect(row).toEqual({ status: 'committed', cleanup_pending: 1 });
        yield* later(async () => {
          const pending = await testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` });
          expect(pending.objects).toHaveLength(1);
          // The scheduled cleanup retries until R2 confirms, then clears the flag.
          await runDocker(testEnv, runDockerCleanup());
          await expect(
            testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` }),
          ).resolves.toMatchObject({
            objects: [],
          });
          await expect(
            testEnv.DB.prepare('SELECT cleanup_pending FROM docker_uploads WHERE id = ?')
              .bind(upload.id)
              .first(),
          ).resolves.toEqual({ cleanup_pending: 0 });
        });
      }),
  );

  it.effect(
    'keeps the cleanup flag while an unrecorded chunk is still under the session prefix',
    () =>
      Effect.gen(function* () {
        const upload = yield* startUpload('team/storage-straggler', null);
        yield* appendUploadChunk(upload, new TextEncoder().encode('recorded'));
        const current = yield* getUpload('team/storage-straggler', upload.id);
        // A request that lost a race wrote this object and has not removed it yet.
        const straggler = `${upload.r2_key}.chunks/9-0-straggler`;
        yield* later(() => testEnv.BUCKET.put(straggler, 'late'));

        yield* cancelUpload(current ?? upload);

        const flag = () =>
          testEnv.DB.prepare('SELECT cleanup_pending FROM docker_uploads WHERE id = ?')
            .bind(upload.id)
            .first();
        yield* later(async () => {
          await expect(flag()).resolves.toEqual({ cleanup_pending: 1 });
          await runDocker(testEnv, runDockerCleanup());
          await expect(testEnv.BUCKET.get(straggler)).resolves.toBeNull();
          await expect(flag()).resolves.toEqual({ cleanup_pending: 0 });
        });
      }),
  );

  it.effect('flags an ended session again when a losing append cannot delete its own chunk', () =>
    Effect.gen(function* () {
      const upload = yield* startUpload('team/storage-stray', null);
      // The session is cancelled, and its cleanup finishes, while this append's
      // chunk is still being written; R2 then refuses the loser's delete.
      const bucket = overrideR2(testEnv.BUCKET, {
        put: async (key, value) => {
          await runDocker(testEnv, cancelUpload(upload));
          return testEnv.BUCKET.put(key, value);
        },
        delete: (keys) =>
          [keys].flat().some((key) => key.includes('.chunks/'))
            ? Promise.reject(new Error('injected R2 delete failure'))
            : testEnv.BUCKET.delete(keys),
      });
      const spyEnv = { ...testEnv, BUCKET: bucket };
      const failure = yield* Effect.flip(
        appendUploadChunk(upload, new TextEncoder().encode('stray')),
      ).pipe(Effect.provide(otherEnv(spyEnv)));
      expect(failure).toBeInstanceOf(UploadConflictError);
      const listChunks = () => testEnv.BUCKET.list({ prefix: `${upload.r2_key}.chunks/` });
      yield* later(async () => {
        await expect(listChunks().then((listed) => listed.objects.length)).resolves.toBe(1);
        await expect(
          testEnv.DB.prepare('SELECT status, cleanup_pending FROM docker_uploads WHERE id = ?')
            .bind(upload.id)
            .first(),
        ).resolves.toEqual({ status: 'cancelled', cleanup_pending: 1 });
        await runDocker(testEnv, runDockerCleanup());
        await expect(listChunks()).resolves.toMatchObject({ objects: [] });
      });
    }),
  );

  it.effect('refuses a digest that is not canonical without changing the session', () =>
    Effect.gen(function* () {
      const upload = yield* startUpload('team/storage-invalid-digest', null);
      const failure = yield* Effect.flip(commitUpload(upload, 'md5:abc', new Uint8Array(), 0));
      expect(failure).toBeInstanceOf(BlobDigestInvalid);
      yield* later(() =>
        expect(
          testEnv.DB.prepare('SELECT status FROM docker_uploads WHERE id = ?')
            .bind(upload.id)
            .first(),
        ).resolves.toEqual({ status: 'started' }),
      );
    }),
  );

  it.effect(
    'coalesces many tiny and empty streamed frames into exact bytes without fragmenting chunks',
    () =>
      Effect.gen(function* () {
        const upload = yield* startUpload('team/storage-tiny-frames', null);
        // Mix zero-length frames, thousands of 1-byte frames spanning multiple 64 KiB slabs,
        // and a >= 64 KiB frame in one streamed PATCH.
        const smallCount = 135_000;
        const largePiece = new Uint8Array(70_000);
        for (let i = 0; i < largePiece.byteLength; i += 1) {
          largePiece[i] = (i * 7) & 0xff;
        }

        const expected = new Uint8Array(smallCount + largePiece.byteLength + 100);
        for (let i = 0; i < smallCount; i += 1) {
          expected[i] = i & 0xff;
        }

        expected.set(largePiece, smallCount);
        for (let i = 0; i < 100; i += 1) {
          expected[smallCount + largePiece.byteLength + i] = (i + 3) & 0xff;
        }

        let phase = 0;
        let smallIndex = 0;
        let tailIndex = 0;
        const tinyStream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (phase === 0) {
              if (smallIndex < smallCount) {
                if (smallIndex % 1000 === 0) {
                  controller.enqueue(new Uint8Array(0));
                }

                controller.enqueue(new Uint8Array([smallIndex & 0xff]));
                smallIndex += 1;
                return;
              }

              phase = 1;
            }

            if (phase === 1) {
              controller.enqueue(largePiece);
              phase = 2;
              return;
            }

            if (tailIndex < 100) {
              controller.enqueue(new Uint8Array([(tailIndex + 3) & 0xff]));
              tailIndex += 1;
              return;
            }

            controller.close();
          },
        });
        const totalSize = yield* appendUploadChunk(upload, tinyStream, null);
        expect(totalSize).toBe(expected.byteLength);

        const row = yield* later(() =>
          testEnv.DB.prepare('SELECT r2_chunks_json FROM docker_uploads WHERE id = ?')
            .bind(upload.id)
            .first<{ r2_chunks_json: string }>(),
        );
        const chunks = decodeUploadChunks(row?.r2_chunks_json ?? '[]');
        expect(chunks).toHaveLength(1);
        expect(chunks[0]?.size).toBe(expected.byteLength);

        const expectedDigest = yield* digestBytes(expected);
        const committed = yield* commitUpload(upload, expectedDigest, new Uint8Array(), 0);
        expect(committed).toEqual({ digest: expectedDigest, size: expected.byteLength });
      }),
    30_000,
  );
});

/**
 * Builds a script-controlled stream that delivers one read of each given size, in mebibytes, as its
 * own chunk. `onCancel` runs if the reader gives up on it.
 */
function streamOf(
  sizes: Array<number>,
  unit: number,
  onCancel?: () => void,
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = sizes[index];
      if (next === undefined) {
        controller.close();
        return;
      }

      index += 1;
      controller.enqueue(new Uint8Array(next * unit).fill(index));
    },
    cancel() {
      onCancel?.();
    },
  });
}

/**
 * Keys of the write markers queued for one upload session.
 */
async function writeMarkers(uploadId: string): Promise<Array<string>> {
  const rows = await testEnv.DB.prepare(
    'SELECT object_key FROM docker_object_deletions WHERE upload_id = ?',
  )
    .bind(uploadId)
    .all<{ object_key: string }>();
  return rows.results.map((row) => row.object_key);
}

/**
 * A run time past the writer lifetime plus the deletion grace a write marker waits, read from D1's
 * clock (`it.effect` runs on `TestClock`).
 */
const afterGraceOfD1 = () =>
  d1TimePlus(MAX_UPLOAD_WRITER_SECONDS + OBJECT_DELETION_GRACE_SECONDS + 1);

/**
 * D1's clock plus `seconds`, in Unix seconds.
 */
const d1TimePlus = (seconds: number) =>
  Effect.promise(() =>
    testEnv.DB.prepare('SELECT unixepoch() + ? AS time').bind(seconds).first<{ time: number }>(),
  ).pipe(Effect.map((row) => row?.time ?? 0));

/**
 * Counts the committed R2 objects of one sha256 digest.
 */
async function blobObjectCount(digest: string): Promise<number> {
  const hex = digest.slice('sha256:'.length);
  const listed = await testEnv.BUCKET.list({
    prefix: `docker/blobs/sha256/${hex.slice(0, 2)}/${hex}/`,
  });
  return listed.objects.length;
}

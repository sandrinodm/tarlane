import { beforeAll, expect, layer } from '@effect/vitest';
import { bucketForInterruptedWrites } from '@tarlane/storage/test';
import { Effect, Fiber, Layer } from 'effect';

import type { Env } from '../../env.ts';
import type { DockerServices } from '../../runtime/layer.ts';

import { makeDockerLayer } from '../../runtime/layer.ts';
import { beforeD1Statement, overrideD1 } from '../../test/d1-spy.ts';
import { applyDockerTestMigrations, testEnv } from '../../test/docker-auth.ts';
import { spyOnR2 } from '../../test/r2-spy.ts';
import { runDocker } from '../../test/run.ts';
import { runDockerCleanup } from '../cleanup/index.ts';
import { ensureDockerRepository } from '../uploads/index.ts';
import { BlobDigestInvalid, BlobDigestMismatch, BlobStore, digestBytes } from './blobs.ts';

const encoder = new TextEncoder();

/**
 * Commits a body through the `BlobStore` service.
 */
const commitBlobStream = (...args: Parameters<BlobStore['Service']['commit']>) =>
  BlobStore.use((blobs) => blobs.commit(...args));

/**
 * Builds a one-shot body stream from text. A script-controlled stream, like the ones the upload
 * routes hand to the commit: workerd cannot pipe a tee of a native stream (`Blob.stream()`, a
 * request body) into a `FixedLengthStream`.
 */
function bodyOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}

/**
 * Builds a body that delivers some bytes and then fails, like a dropped client.
 */
function failingBody(text: string): ReadableStream<Uint8Array> {
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) {
        controller.error(new Error('client disconnected'));
        return;
      }

      sent = true;
      controller.enqueue(encoder.encode(text));
    },
  });
}

/**
 * Lists the R2 objects stored for one blob digest.
 */
async function blobObjects(digest: string): Promise<Array<string>> {
  const hex = digest.slice('sha256:'.length);
  const listed = await testEnv.BUCKET.list({
    prefix: `docker/blobs/sha256/${hex.slice(0, 2)}/${hex}/`,
  });
  return listed.objects.map((object) => object.key);
}

/**
 * Computes the digest of some text.
 */
function digestOf(text: string) {
  return digestBytes(encoder.encode(text));
}

/**
 * Services for a different env (a spied bucket, a failing database) inside a test that runs on the
 * shared layer. Layers are memoized per fiber, so the store layers would be reused from the shared
 * layer unless this one is fresh.
 */
const otherEnv = (env: Env): Layer.Layer<DockerServices> => Layer.fresh(makeDockerLayer(env));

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
 * Awaits a promise as an Effect, so assertions on R2 and D1 read inline.
 */
const later = <A>(run: () => PromiseLike<A>) => Effect.promise(run);

layer(makeDockerLayer(testEnv))('commitBlobStream', (it) => {
  beforeAll(async () => {
    await applyDockerTestMigrations();
    await Promise.all(
      [
        'team/blob-commit',
        'team/blob-mismatch',
        'team/blob-size',
        'team/blob-error',
        'team/blob-r2',
        'team/blob-first',
        'team/blob-second',
        'team/blob-third',
      ].map((repository) => runDocker(testEnv, ensureDockerRepository(repository))),
    );
  });

  it.effect('stores bytes whose digest matches and links the blob to the repository', () =>
    Effect.gen(function* () {
      const text = 'blob commit happy path';
      const digest = yield* digestOf(text);
      const result = yield* commitBlobStream(
        'team/blob-commit',
        digest,
        bodyOf(text),
        text.length,
        null,
      );
      expect(result).toEqual({ digest, size: text.length });
      const keys = yield* later(() => blobObjects(digest));
      expect(keys).toHaveLength(1);
      yield* later(async () => {
        await expect(
          testEnv.BUCKET.get(keys[0] ?? '').then((object) => object?.text()),
        ).resolves.toBe(text);
        await expect(
          testEnv.DB.prepare(
            'SELECT 1 AS linked FROM docker_repository_blobs WHERE repository_name = ? AND blob_digest = ?',
          )
            .bind('team/blob-commit', digest)
            .first(),
        ).resolves.toEqual({ linked: 1 });
      });
    }),
  );

  it.effect('leaves no object behind when the bytes do not match the expected digest', () =>
    Effect.gen(function* () {
      const expected = yield* digestOf('what the client promised');
      const failure = yield* Effect.flip(
        commitBlobStream(
          'team/blob-mismatch',
          expected,
          bodyOf('what the client sent'),
          'what the client sent'.length,
          null,
        ),
      );
      expect(failure).toBeInstanceOf(BlobDigestMismatch);
      expect(failure).toMatchObject({ expected });
      yield* later(async () => {
        await expect(blobObjects(expected)).resolves.toEqual([]);
        await expect(
          testEnv.DB.prepare('SELECT 1 FROM docker_blobs WHERE digest = ?').bind(expected).first(),
        ).resolves.toBeNull();
      });
    }),
  );

  it.effect(
    'fails with StorageError and leaves no object when the body is shorter than the declared size',
    () =>
      Effect.gen(function* () {
        const text = 'size mismatch body';
        const digest = yield* digestOf(text);
        const failure = yield* Effect.flip(
          commitBlobStream('team/blob-size', digest, bodyOf(text), text.length + 5, null),
        );
        expect(failure).toMatchObject({ _tag: 'StorageError' });
        yield* later(() => expect(blobObjects(digest)).resolves.toEqual([]));
      }).pipe(
        Effect.provide(
          otherEnv({ ...testEnv, BUCKET: bucketForInterruptedWrites(testEnv.BUCKET) }),
        ),
      ),
  );

  it.effect(
    'fails with StorageError and leaves no object when the body stream errors mid-way',
    () =>
      Effect.gen(function* () {
        const digest = yield* digestOf('a body that never arrives in full');
        const failure = yield* Effect.flip(
          commitBlobStream(
            'team/blob-error',
            digest,
            failingBody('partial'),
            'a body that never arrives in full'.length,
            null,
          ),
        );
        expect(failure).toMatchObject({ _tag: 'StorageError' });
        yield* later(async () => {
          await expect(blobObjects(digest)).resolves.toEqual([]);
          await expect(
            testEnv.DB.prepare('SELECT 1 FROM docker_blobs WHERE digest = ?').bind(digest).first(),
          ).resolves.toBeNull();
        });
      }).pipe(
        Effect.provide(
          otherEnv({ ...testEnv, BUCKET: bucketForInterruptedWrites(testEnv.BUCKET) }),
        ),
      ),
  );

  it.effect('fails with StorageError and cancels the body when R2 rejects the write', () =>
    Effect.gen(function* () {
      const text = 'r2 refuses this blob';
      const digest = yield* digestOf(text);
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(text.slice(0, 5)));
        },
        pull() {
          // Never finishes: the failed write must not leave the request waiting on this.
          return new Promise<void>(() => {});
        },
        cancel() {
          cancelled = true;
        },
      });
      const spy = spyOnR2(testEnv, { failPut: (key) => key.startsWith('docker/blobs/') });
      const failure = yield* Effect.flip(
        commitBlobStream('team/blob-r2', digest, body, text.length, null),
      ).pipe(Effect.provide(otherEnv(spy.env)));
      expect(failure).toMatchObject({ _tag: 'StorageError' });
      expect(spy.putKeys).toHaveLength(1);
      yield* later(async () => {
        await expect.poll(() => cancelled).toBe(true);
        await expect(blobObjects(digest)).resolves.toEqual([]);
      });
    }),
  );

  it.effect(
    'stops reading the body when R2 rejects the write inside an uninterruptible request',
    () =>
      Effect.gen(function* () {
        // Even when a caller masks interruption, a failed write must stop
        // the hashing branch before it drains the rest of the body.
        const mebibyte = 1024 * 1024;
        const chunks = 32;
        const read = { pulls: 0, cancelled: false };
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (read.pulls === chunks) {
              controller.close();
              return;
            }

            read.pulls += 1;
            controller.enqueue(new Uint8Array(mebibyte));
          },
          cancel() {
            read.cancelled = true;
          },
        });
        const spy = spyOnR2(testEnv, { failPut: (key) => key.startsWith('docker/blobs/') });
        const failure = yield* Effect.flip(
          Effect.uninterruptible(
            commitBlobStream(
              'team/blob-r2',
              `sha256:${'0'.repeat(64)}`,
              body,
              chunks * mebibyte,
              null,
            ),
          ),
        ).pipe(Effect.provide(otherEnv(spy.env)));
        expect(failure).toMatchObject({ _tag: 'StorageError' });
        yield* later(() => expect.poll(() => read.cancelled).toBe(true));
        expect(read.pulls).toBeLessThan(chunks);
      }),
  );

  it.effect(
    'never reads the body more than a few chunks ahead of a slow R2 write',
    () =>
      Effect.gen(function* () {
        // A fast hash must not pull the whole layer while R2 lags behind (the old
        // tee() queued every unread chunk in memory). One reader waits for both
        // consumers before it reads again.
        const mebibyte = 1024 * 1024;
        const chunks = 40;
        const progress = { pulls: 0, consumedBytes: 0, maxLead: 0 };
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (progress.pulls === chunks) {
              controller.close();
              return;
            }

            progress.pulls += 1;
            progress.maxLead = Math.max(
              progress.maxLead,
              progress.pulls - Math.floor(progress.consumedBytes / mebibyte),
            );
            controller.enqueue(new Uint8Array(mebibyte).fill(7));
          },
        });
        const expected = yield* digestBytes(new Uint8Array(chunks * mebibyte).fill(7));
        // R2 stalls after every mebibyte until the reader has stopped pulling: the
        // source then runs as far ahead as the pump lets it, however fast or
        // loaded the machine is, so the measured lead is the worst case and does
        // not depend on wall-clock time.
        const settled = (): Promise<void> => {
          const waitQuiet = (quietTurns: number): Promise<void> => {
            if (quietTurns >= 5) {
              return Promise.resolve();
            }

            const before = progress.pulls;
            return nextTurn().then(() => waitQuiet(progress.pulls === before ? quietTurns + 1 : 0));
          };
          return waitQuiet(0);
        };
        const spy = spyOnR2(testEnv, {
          slowPut: {
            match: (key) => key.startsWith('docker/blobs/'),
            onChunk: (bytes) => {
              const before = Math.floor(progress.consumedBytes / mebibyte);
              progress.consumedBytes += bytes;
              return Math.floor(progress.consumedBytes / mebibyte) > before
                ? settled()
                : Promise.resolve();
            },
          },
        });

        yield* ensureDockerRepository('team/blob-lag');
        const committed = yield* commitBlobStream(
          'team/blob-lag',
          expected,
          body,
          chunks * mebibyte,
          null,
        ).pipe(Effect.provide(otherEnv(spy.env)));
        expect(committed).toEqual({ digest: expected, size: chunks * mebibyte });
        expect(progress.pulls).toBe(chunks);
        expect(progress.maxLead).toBeLessThanOrEqual(4);
        yield* later(() => expect(blobObjects(expected)).resolves.toHaveLength(1));
      }),
    // No assertion depends on time; the limit only covers a slow, loaded machine.
    60_000,
  );

  it.effect(
    'deduplicates a matching commit without oracle-branching on global blob existence before verification',
    () =>
      Effect.gen(function* () {
        const text = 'stored twice';
        const digest = yield* digestOf(text);
        const absentDigest = yield* digestOf('never stored anywhere');
        yield* commitBlobStream('team/blob-first', digest, bodyOf(text), text.length, null);
        const existingSpy = spyOnR2(testEnv);
        const absentSpy = spyOnR2(testEnv);
        const { second, existingMismatch, absentMismatch } = yield* Effect.gen(function* () {
          const secondCommit = yield* commitBlobStream(
            'team/blob-second',
            digest,
            bodyOf(text),
            text.length,
            null,
          );
          const hitFailure = yield* Effect.flip(
            commitBlobStream('team/blob-second', digest, bodyOf('stored twicE'), text.length, null),
          ).pipe(Effect.provide(otherEnv(existingSpy.env)));
          const missFailure = yield* Effect.flip(
            commitBlobStream(
              'team/blob-second',
              absentDigest,
              bodyOf('stored twicE'),
              text.length,
              null,
            ),
          ).pipe(Effect.provide(otherEnv(absentSpy.env)));
          return {
            second: secondCommit,
            existingMismatch: hitFailure,
            absentMismatch: missFailure,
          };
        });
        expect(second).toEqual({ digest, size: text.length });
        expect(existingMismatch).toBeInstanceOf(BlobDigestMismatch);
        expect(absentMismatch).toBeInstanceOf(BlobDigestMismatch);
        // Mismatched commits must take the same R2 path whether or not another repository stores
        // the candidate digest.
        expect(existingSpy.putKeys.length).toBe(absentSpy.putKeys.length);
        yield* later(() => expect(blobObjects(digest)).resolves.toHaveLength(1));
      }),
  );

  it.effect(
    'fails with StorageError when the body errors while verifying an already stored digest',
    () =>
      Effect.gen(function* () {
        const text = 'stored then broken';
        const digest = yield* digestOf(text);
        yield* commitBlobStream('team/blob-first', digest, bodyOf(text), text.length, null);

        const failure = yield* Effect.flip(
          commitBlobStream('team/blob-third', digest, failingBody('stored'), text.length, null),
        );
        expect(failure).toMatchObject({ _tag: 'StorageError' });
        yield* later(() => expect(blobObjects(digest)).resolves.toHaveLength(1));
      }),
  );

  it.effect('removes the stored object when recording the blob fails', () =>
    Effect.gen(function* () {
      const text = 'recorded never';
      const digest = yield* digestOf(text);
      const db = overrideD1(testEnv.DB, {
        // The insert runs in a batch, so it is swapped for a real statement
        // that D1 rejects (same five binds), failing the whole batch.
        prepare: (query: string) =>
          testEnv.DB.prepare(
            query.includes('INSERT INTO docker_blobs')
              ? 'SELECT * FROM d1_is_down WHERE ? AND ? AND ? AND ? AND ?'
              : query,
          ),
      });
      const env = { ...testEnv, DB: db };
      const failure = yield* Effect.flip(
        commitBlobStream('team/blob-r2', digest, bodyOf(text), text.length, null),
      ).pipe(Effect.provide(otherEnv(env)));
      expect(failure).toMatchObject({ _tag: 'DatabaseError' });
      yield* later(() => expect(blobObjects(digest)).resolves.toEqual([]));
    }),
  );

  it.effect(
    'queues the commit key before the put and removes it with the row that records the blob',
    () =>
      Effect.gen(function* () {
        const queued = (key: string) =>
          later(() =>
            testEnv.DB.prepare(
              'SELECT object_key FROM docker_object_deletions WHERE object_key = ?',
            )
              .bind(key)
              .first(),
          );
        const d1Time = (seconds: number) =>
          later(() =>
            testEnv.DB.prepare('SELECT unixepoch() + ? AS time')
              .bind(seconds)
              .first<{ time: number }>(),
          ).pipe(Effect.map((row) => row?.time ?? 0));

        // A recorded commit leaves no queue row.
        const recordedText = 'recorded commit intent';
        const recordedDigest = yield* digestOf(recordedText);
        yield* commitBlobStream(
          'team/blob-commit',
          recordedDigest,
          bodyOf(recordedText),
          recordedText.length,
          null,
        );
        const [recordedKey] = yield* later(() => blobObjects(recordedDigest));
        expect(yield* queued(recordedKey ?? '')).toBeNull();

        // The Worker dies after the put, before the row is written, and cannot delete the object.
        const text = 'stored but never recorded';
        const digest = yield* digestOf(text);
        let notifyRecording: (() => void) | undefined;
        const recording = new Promise<void>((resolve) => {
          notifyRecording = resolve;
        });
        const stalled = beforeD1Statement(
          testEnv,
          (query) => query.includes('INSERT INTO docker_blobs'),
          () => {
            notifyRecording?.();
            return new Promise<void>(() => {});
          },
        );
        const failedDelete = spyOnR2(
          { ...testEnv, DB: stalled.DB },
          {
            failDelete: () => true,
          },
        );
        const writer = yield* commitBlobStream(
          'team/blob-commit',
          digest,
          bodyOf(text),
          text.length,
          null,
        ).pipe(Effect.provide(otherEnv(failedDelete.env)), Effect.forkChild);
        yield* later(() => recording);
        yield* Fiber.interrupt(writer);
        const [key] = yield* later(() => blobObjects(digest));
        expect(key).toBeDefined();
        expect(yield* queued(key ?? '')).toEqual({ object_key: key });

        // Not deleted while a slow commit could still record it, then deleted.
        yield* runDockerCleanup(yield* d1Time(2 * 60 * 60));
        yield* later(() => expect(blobObjects(digest)).resolves.toEqual([key]));
        yield* runDockerCleanup(yield* d1Time(7 * 60 * 60 + 1));
        yield* later(() => expect(blobObjects(digest)).resolves.toEqual([]));
        expect(yield* queued(key ?? '')).toBeNull();
      }),
  );

  it.effect('refuses a digest that is not canonical before touching the body', () =>
    Effect.gen(function* () {
      let read = false;
      // A zero high-water mark keeps the stream from pulling before anyone reads it.
      const body = new ReadableStream<Uint8Array>(
        {
          pull() {
            read = true;
          },
        },
        { highWaterMark: 0 },
      );
      const failure = yield* Effect.flip(
        commitBlobStream('team/blob-first', 'sha256:not-a-digest', body, 1, null),
      );
      expect(failure).toBeInstanceOf(BlobDigestInvalid);
      expect(failure).toMatchObject({ digest: 'sha256:not-a-digest' });
      expect(read).toBe(false);
    }),
  );
});

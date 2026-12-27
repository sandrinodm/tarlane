import { beforeAll, expect, it } from '@effect/vitest';
import { Hashing } from '@tarlane/crypto';
import { parseManifestPayload } from '@tarlane/oci';
import { bucketForInterruptedWrites } from '@tarlane/storage/test';
import { Effect, Fiber, Layer, Schema } from 'effect';
import { TestClock } from 'effect/testing';

import { makeDockerLayer } from '../../runtime/layer.ts';
import { applyDockerTestMigrations, testEnv } from '../../test/docker-auth.ts';
import { overrideR2 } from '../../test/r2-spy.ts';
import { ManifestStore } from '../manifests/index.ts';
import { BlobStore, digestBytes } from './blobs.ts';
import { MAX_MANIFEST_WRITER_SECONDS, MAX_OBJECT_WRITER_SECONDS } from './intents.ts';

/**
 * Encodes an OCI index fixture as JSON.
 */
const encodeIndexJson = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      schemaVersion: Schema.Number,
      mediaType: Schema.String,
      manifests: Schema.Array(Schema.Unknown),
    }),
  ),
);

beforeAll(applyDockerTestMigrations);

for (const kind of ['blob', 'manifest'] as const) {
  it.effect(
    `aborts a ${kind} put at its writer deadline so releasing it cannot land an object`,
    () =>
      Effect.gen(function* () {
        const repository = `writer-deadline/${kind}`;
        yield* Effect.promise(() =>
          testEnv.DB.prepare(
            'INSERT INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
          )
            .bind(repository, repository)
            .run(),
        );
        const mediaType = 'application/vnd.oci.image.index.v1+json';
        const bytes = new TextEncoder().encode(
          kind === 'blob'
            ? repository
            : encodeIndexJson({ schemaVersion: 2, mediaType, manifests: [] }),
        );
        const digest = yield* digestBytes(bytes).pipe(Effect.provide(Hashing.layer));
        let key = '';
        let release: (() => void) | undefined;
        let started: (() => void) | undefined;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const putStarted = new Promise<void>((resolve) => {
          started = resolve;
        });
        let settled: Promise<string> | undefined;
        const bucket = overrideR2(testEnv.BUCKET, {
          put: (objectKey, value) => {
            key = objectKey;
            const put = gate.then(() =>
              bucketForInterruptedWrites(testEnv.BUCKET).put(objectKey, value),
            );
            settled = put.then(
              () => 'resolved',
              () => 'rejected',
            );
            started?.();
            return put;
          },
        });
        const publication = Effect.gen(function* () {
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
          } else {
            yield* ManifestStore.use((store) =>
              store.put({
                repository,
                reference: 'latest',
                digest,
                bytes,
                manifest: parseManifestPayload(mediaType, bytes),
                tags: ['latest'],
                credentialId: null,
                userAgent: null,
              }),
            );
          }
        });
        const writer = yield* publication.pipe(
          Effect.uninterruptible,
          Effect.provide(Layer.fresh(makeDockerLayer({ ...testEnv, BUCKET: bucket }))),
          Effect.forkChild,
        );
        yield* Effect.promise(() => putStarted);
        const lifetime = kind === 'blob' ? MAX_OBJECT_WRITER_SECONDS : MAX_MANIFEST_WRITER_SECONDS;
        yield* TestClock.adjust(`${lifetime - 1} seconds`);
        expect(writer.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust('1 second');
        yield* Effect.promise(() =>
          expect.poll(() => writer.pollUnsafe(), { timeout: 1000 }).toBeDefined(),
        ).pipe(Effect.ensuring(Effect.sync(() => release?.())));
        const failure = yield* Effect.flip(Fiber.join(writer));
        expect(failure).toMatchObject({ _tag: 'ObjectIntentLost' });
        release?.();
        yield* Effect.promise(() => expect(settled).resolves.toBe('rejected'));
        yield* Effect.promise(() => expect(testEnv.BUCKET.head(key)).resolves.toBeNull());
        const table = kind === 'blob' ? 'docker_blobs' : 'docker_manifests';
        yield* Effect.promise(() =>
          expect(
            testEnv.DB.prepare(`SELECT 1 FROM ${table} WHERE digest = ?`).bind(digest).first(),
          ).resolves.toBeNull(),
        );
      }),
    10_000,
  );
}

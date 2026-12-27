import type { DatabaseError } from '@tarlane/db/d1';
import type { DigestAlgorithm } from '@tarlane/oci';
import type { StorageError } from '@tarlane/storage';

import { Hashing, Ids } from '@tarlane/crypto';
import { Database } from '@tarlane/db/d1';
import { parseDigest, webCryptoDigestName } from '@tarlane/oci';
import { ObjectStorage } from '@tarlane/storage';
import { Clock, Context, Effect, Layer, Schema } from 'effect';

import {
  ObjectIntentLost,
  objectPublicationGuard,
  refineIntentLoss,
  retireOwnObject,
  writeBeforeDeadline,
  MAX_OBJECT_WRITER_SECONDS,
} from './intents.ts';
import { dockerBlobKey } from './keys.ts';
import { hashedFixedLengthBody } from './streams.ts';

/**
 * Milliseconds in one second, to convert the Clock's millisecond time to seconds.
 */
const MILLIS_PER_SECOND = 1000;

/**
 * Computes the digest of a byte array, sha256 unless another algorithm is requested.
 */
export const digestBytes = Effect.fnUntraced(function* (
  bytes: Uint8Array,
  algorithm: DigestAlgorithm = 'sha256',
) {
  const hashing = yield* Hashing;
  return `${algorithm}:${yield* hashing.digestHex(webCryptoDigestName(algorithm), bytes)}`;
});

/**
 * Stored blob row used to decide whether committed bytes need a new R2 object.
 */
type StoredBlobRow = {
  /**
   * R2 key holding the verified blob bytes.
   */
  r2_key: string;
};

/**
 * Successful blob commit result.
 */
export type CommittedBlob = {
  /**
   * Verified blob digest.
   */
  digest: string;

  /**
   * Verified blob size in bytes.
   */
  size: number;
};

/**
 * Raised when the digest a client asked to commit is not a supported canonical digest.
 */
export class BlobDigestInvalid extends Schema.TaggedError<BlobDigestInvalid>()(
  'BlobDigestInvalid',
  {
    /**
     * The digest as the client sent it.
     */
    digest: Schema.String,
  },
) {}

/**
 * Raised when the committed bytes do not hash to the digest the client asked for.
 */
export class BlobDigestMismatch extends Schema.TaggedError<BlobDigestMismatch>()(
  'BlobDigestMismatch',
  {
    /**
     * The digest the client expected.
     */
    expected: Schema.String,
  },
) {}

/**
 * Positional argument tuple for {@link BlobStore.commit}.
 */
type CommitBlobArgs = [
  repository: string,
  expectedDigest: string,
  body: ReadableStream<Uint8Array>,
  size: number,
  credentialId: string | null,
  options?: { linkToRepository: boolean },
];

/**
 * Content-addressed blob storage: verifies streamed bytes against their digest and records them in
 * R2 and D1.
 */
export class BlobStore extends Context.Service<
  BlobStore,
  {
    /**
     * Streams a body into R2 while hashing it, then records the blob. Upload sessions defer the
     * link until their terminal D1 batch.
     *
     * Fails with `BlobDigestInvalid` or `BlobDigestMismatch` when the digest is not canonical or
     * the bytes do not match it; nothing is stored then.
     */
    readonly commit: (
      ...args: CommitBlobArgs
    ) => Effect.Effect<
      CommittedBlob,
      BlobDigestInvalid | BlobDigestMismatch | ObjectIntentLost | DatabaseError | StorageError
    >;

    /**
     * Reports whether a verified blob row and its backing R2 object already exist for `digest`.
     * Callers must only consult this after proving possession of bytes matching `digest`.
     */
    readonly hasStored: (digest: string) => Effect.Effect<boolean, DatabaseError | StorageError>;
  }
>()('@tarlane/docker-registry/BlobStore') {
  /**
   * Builds the service from the database, object storage and id source.
   *
   * Construction does no I/O and starts no fibers.
   */
  static readonly layer: Layer.Layer<BlobStore, never, Database | ObjectStorage | Ids> =
    Layer.effect(
      BlobStore,
      Effect.gen(function* () {
        const context = yield* Effect.context<Database | ObjectStorage | Ids>();
        return BlobStore.of({
          commit: (...args) => commit(...args).pipe(Effect.provideContext(context)),
          hasStored: (digest) =>
            findStoredBlob(digest).pipe(
              Effect.map((row) => row !== null),
              Effect.provideContext(context),
            ),
        });
      }),
    );
}

/**
 * Finds a committed blob whose R2 object still exists.
 */
const findStoredBlob = Effect.fnUntraced(function* (digest: string) {
  const database = yield* Database;
  const storage = yield* ObjectStorage;
  const row = yield* database.d1('dockerBlobs.findStored', (d1) =>
    d1
      .prepare('SELECT r2_key FROM docker_blobs WHERE digest = ?')
      .bind(digest)
      .first<StoredBlobRow>(),
  );
  if (row === null) {
    return null;
  }

  return (yield* storage.head(row.r2_key)) === null ? null : row;
});

/**
 * Links a verified blob to a repository.
 */
const linkBlob = Effect.fnUntraced(function* (
  repository: string,
  digest: string,
  credentialId: string | null,
) {
  const database = yield* Database;
  yield* database.d1('dockerRepositoryBlobs.link', (d1) =>
    d1
      .prepare(
        `
          INSERT OR IGNORE INTO docker_repository_blobs (repository_name, blob_digest, linked_by_credential_id)
          VALUES (?, ?, ?)
          ON CONFLICT(repository_name, blob_digest) DO UPDATE SET created_at = unixepoch()
        `,
      )
      .bind(repository, digest, credentialId)
      .run(),
  );
});

/**
 * How often a commit tries to record its blob while other requests change the same row.
 */
const MAX_RECORD_ATTEMPTS = 3;

/**
 * Records verified blob metadata and returns the R2 key that won the record.
 *
 * Concurrent first-time commits of the same digest each write their own object. The first insert
 * wins; a loser sees the stored key differ from its own and deletes its now-unreferenced copy. An
 * existing row is only replaced when its object is gone from R2, so a duplicate never orphans the
 * object the row already references.
 *
 * The statement that makes `key` live also takes it off the deletion queue (see
 * {@link queueCommitObject}), so a recorded commit leaves no queue row. Fails with
 * `ObjectIntentLost` when the scheduled cleanup claimed the key first (the batch then rolled back
 * as a whole), or when the digest's row kept changing: no row references the key then.
 */
export const recordBlob = Effect.fnUntraced(function* (
  digest: string,
  size: number,
  key: string,
  object: R2Object | null,
) {
  const database = yield* Database;
  const storage = yield* ObjectStorage;
  // Another attempt only runs when a concurrent delete or commit changed the
  // conflicting row after the insert saw it.
  for (let attempt = 0; attempt < MAX_RECORD_ATTEMPTS; attempt += 1) {
    const [, insertedRows] = yield* database
      .d1('dockerBlobs.insert', (d1) =>
        d1.batch<StoredBlobRow>([
          objectPublicationGuard(d1, key),
          d1
            .prepare(
              `
              INSERT INTO docker_blobs (digest, size, r2_key, r2_etag, r2_version)
              VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(digest) DO NOTHING
              RETURNING r2_key
            `,
            )
            .bind(digest, size, key, object?.etag ?? null, object?.version ?? null),
          dequeueRecordedObject(d1, key),
        ]),
      )
      .pipe(Effect.mapError(refineIntentLoss));
    const inserted = insertedRows?.results[0];
    if (inserted !== undefined) {
      return inserted.r2_key;
    }

    const existing = yield* database.d1('dockerBlobs.findRecorded', (d1) =>
      d1
        .prepare('SELECT r2_key FROM docker_blobs WHERE digest = ?')
        .bind(digest)
        .first<StoredBlobRow>(),
    );
    if (existing === null) {
      continue;
    }

    if ((yield* storage.head(existing.r2_key)) !== null) {
      return existing.r2_key;
    }

    // The row points at a missing object: take it over, but only from the
    // exact key observed so a concurrent winner is never overwritten.
    const [, replacedRows] = yield* database
      .d1('dockerBlobs.replace', (d1) =>
        d1.batch<StoredBlobRow>([
          objectPublicationGuard(d1, key),
          d1
            .prepare(
              `
              UPDATE docker_blobs
              SET size = ?, r2_key = ?, r2_etag = ?, r2_version = ?
              WHERE digest = ? AND r2_key = ?
              RETURNING r2_key
            `,
            )
            .bind(
              size,
              key,
              object?.etag ?? null,
              object?.version ?? null,
              digest,
              existing.r2_key,
            ),
          dequeueRecordedObject(d1, key),
        ]),
      )
      .pipe(Effect.mapError(refineIntentLoss));
    const replaced = replacedRows?.results[0];
    if (replaced !== undefined) {
      return replaced.r2_key;
    }
  }

  return yield* new ObjectIntentLost();
});

/**
 * Removes a commit's queued key in the batch that recorded it, but only when a blob row now
 * references the key: a row the batch did not move keeps it queued for the scheduled cleanup.
 */
function dequeueRecordedObject(d1: D1Database, key: string): D1PreparedStatement {
  return d1
    .prepare(
      `
        DELETE FROM docker_object_deletions
        WHERE object_key = ? AND EXISTS (SELECT 1 FROM docker_blobs WHERE r2_key = ?)
      `,
    )
    .bind(key, key);
}

/**
 * How much longer than the deletion grace a commit's queued key waits: the commit writer's whole
 * lifetime, so the cleanup never claims the intent of a writer that is still within its deadline.
 * The publication guard, rather than this delay, prevents a late writer from publishing a retired
 * object.
 */
const COMMIT_INTENT_DELAY_SECONDS = MAX_OBJECT_WRITER_SECONDS;

/**
 * Queues the key a commit is about to write, before the object exists, so a Worker that dies
 * between the put and {@link recordBlob} leaves a queued key the scheduled cleanup deletes, never an
 * object nothing records.
 */
const queueCommitObject = Effect.fnUntraced(function* (key: string) {
  const database = yield* Database;
  yield* database.d1('dockerBlobs.queueObject', (d1) =>
    d1
      .prepare(
        'INSERT INTO docker_object_deletions (object_key, created_at) VALUES (?, unixepoch() + ?)',
      )
      .bind(key, COMMIT_INTENT_DELAY_SECONDS)
      .run(),
  );
});

/**
 * Streams committed blob bytes into R2 while computing and validating the digest.
 *
 * Bytes are written to a commit-specific key, never to a key another blob row may already
 * reference, so a mismatched upload can only delete its own object. Global blob existence is never
 * queried before the uploaded bytes are verified against `expectedDigest`, preventing a
 * cross-repository digest existence oracle; deduplication runs in {@link recordBlob} after the
 * digest matches.
 *
 * The key is queued for deletion before the object is written and leaves the queue with the row
 * that records it. Every failure after the object may exist, including interruption, retires it
 * through the cleanup's atomic claim (see {@link retireOwnObject}): a record batch that committed
 * but lost its reply keeps its object, and the queued key covers a Worker that dies first. The body
 * is cancelled so a half-consumed body never keeps the request waiting.
 *
 * A commit whose intent the cleanup claimed while its reply was delayed succeeds through the blob
 * already stored for the digest, when there is one; otherwise it fails with `ObjectIntentLost` and
 * a retry writes a new key.
 */
const commit = Effect.fn('BlobStore.commit')(function* (...args: CommitBlobArgs) {
  const [repository, expectedDigest, body, size, credentialId, options] = args;
  const { linkToRepository } = options ?? { linkToRepository: true };
  const parsedDigest = parseDigest(expectedDigest);
  if (parsedDigest === null) {
    return yield* new BlobDigestInvalid({ digest: expectedDigest });
  }

  const storage = yield* ObjectStorage;
  const ids = yield* Ids;
  const key = dockerBlobKey(parsedDigest, yield* ids.uuid);
  const deadline = (yield* Clock.currentTimeMillis) + MAX_OBJECT_WRITER_SECONDS * MILLIS_PER_SECOND;
  yield* queueCommitObject(key);
  yield* Effect.gen(function* () {
    // One reader feeds the digest and R2 chunk by chunk, so the source never
    // runs ahead of the slower of the two.
    const [object, verified] = yield* writeBeforeDeadline(
      Effect.scoped(
        Effect.gen(function* () {
          const hashed = yield* hashedFixedLengthBody(body, size, parsedDigest.algorithm, key);
          // Concurrent branches inherit the caller's interruption mask. Keep
          // both interruptible so either failure can stop the other branch
          // before the scope aborts the stream.
          return yield* Effect.all(
            [
              Effect.interruptible(storage.put(key, hashed.readable)),
              Effect.interruptible(hashed.pump),
            ],
            { concurrency: 2 },
          );
        }),
      ),
      deadline,
    );
    if (verified.digest !== expectedDigest || verified.size !== size) {
      yield* storage.delete(key);
      return yield* new BlobDigestMismatch({ expected: expectedDigest });
    }

    const storedKey = yield* recordBlob(expectedDigest, size, key, object).pipe(
      Effect.catchTag('ObjectIntentLost', (lost) =>
        Effect.gen(function* () {
          // Only the object this write put is gone; another write of the same
          // bytes may already be stored, and then this one is done as well.
          const stored = yield* findStoredBlob(expectedDigest);
          return stored === null || stored.r2_key === key ? yield* lost : stored.r2_key;
        }),
      ),
    );
    if (storedKey !== key) {
      // No row references this key: the record batch did not move it.
      yield* storage.deleteQuietly([key]);
    }

    return undefined;
  }).pipe(
    // onError (not tapError) so defects and interruption also retire the
    // object instead of leaving it behind with no row pointing at it.
    Effect.onError(() => retireOwnObject(key)),
  );

  if (linkToRepository) {
    yield* linkBlob(repository, expectedDigest, credentialId);
  }

  return { digest: expectedDigest, size } satisfies CommittedBlob;
});

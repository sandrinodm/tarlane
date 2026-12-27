import type { Database, DatabaseError } from '@tarlane/db/d1';
import type { ParsedManifest, parseReference } from '@tarlane/oci';

import { Ids } from '@tarlane/crypto';
import * as Sql from '@tarlane/db/sql';
import { requiredBlobDigests } from '@tarlane/oci';
import { ObjectStorage } from '@tarlane/storage';
import { Clock, Context, Effect, Layer, Schema } from 'effect';

import type { Provided } from '../../runtime/provided.ts';
import type { ManifestRow, PutManifestInput } from './statements.ts';

import {
  ObjectIntentLost,
  objectPublicationGuard,
  refineIntentLoss,
  retireOwnObject,
  writeBeforeDeadline,
  MAX_MANIFEST_WRITER_SECONDS,
} from '../objects/intents.ts';
import { dockerManifestKey } from '../objects/keys.ts';
import { fixedLengthBody } from '../objects/streams.ts';
import {
  auditManifestDelete,
  auditManifestPull,
  auditManifestPut,
  bestEffortAudit,
  d1,
  recordFailedPush,
} from './audit.ts';
import {
  childManifestDigests,
  isGuardFailure,
  isRowTooBig,
  manifestStatements,
  pushAttemptStatement,
  referenceGuards,
  tagStatements,
} from './statements.ts';

export type { ManifestRow };

/**
 * Milliseconds in one second, to convert the Clock's millisecond time to seconds.
 */
const MILLIS_PER_SECOND = 1000;

/**
 * Digest or tag a manifest request names, as parsed by `parseReference`.
 */
type ManifestReference = NonNullable<ReturnType<typeof parseReference>>;

/**
 * Raised when D1 refuses a manifest row because its metadata is too large for a row; the stored
 * object is removed again.
 */
class ManifestMetadataTooLarge extends Schema.TaggedError<ManifestMetadataTooLarge>()(
  'ManifestMetadataTooLarge',
  {},
) {}

/**
 * Raised when a blob or child manifest the manifest names stopped being available between
 * validation and publication (garbage collection, a delete), so the batch refused to publish it.
 */
class ManifestReferencesMissing extends Schema.TaggedError<ManifestReferencesMissing>()(
  'ManifestReferencesMissing',
  {
    /**
     * Blob digests that are not linked to the repository.
     */
    blobs: Schema.Array(Schema.String),

    /**
     * Child manifest digests that are not live in the repository.
     */
    manifests: Schema.Array(Schema.String),
  },
) {}

/**
 * Raised when a manifest cannot be deleted because live indexes in the repository still name it.
 */
class ManifestReferenced extends Schema.TaggedError<ManifestReferenced>()('ManifestReferenced', {
  /**
   * Digests of some of the indexes that name the manifest.
   */
  parents: Schema.Array(Schema.String),
}) {}

/**
 * Most parent digests a refused delete reports.
 */
const MAX_REPORTED_PARENTS = 10;

/**
 * SQL for the live manifests in repository `?1` that name manifest `?2` as a child. A `subject` is
 * not a child: a signature may outlive the image it signs.
 */
const LIVE_PARENTS_SQL = `
  SELECT parent.digest
  FROM docker_manifest_descriptors d
  INNER JOIN docker_manifests parent
    ON parent.repository_name = d.repository_name AND parent.digest = d.manifest_digest
  WHERE d.repository_name = ?1 AND d.target_digest = ?2 AND d.target_kind = 'manifest'
    AND d.purpose <> 'subject' AND parent.deleted_at IS NULL
`;

/**
 * Stores a validated manifest: queues the object key it is about to write, writes the R2 object
 * under that key, then runs one batch that checks the referenced blobs and child manifests still
 * exist, takes the key off the queue and writes the push attempt, manifest row, descriptors and tag
 * moves; then best-effort audit rows.
 *
 * Every write has its own object key. Queuing it before the object exists means a push that fails
 * or dies at any point leaves a queued key, never an object nothing records. The object a re-push
 * replaces is never deleted here: a trigger queues it in the statement that moves the row, and the
 * scheduled cleanup deletes it only after a grace period, so a pull that already resolved the old
 * row can still read it.
 */
const put = Effect.fn('ManifestStore.put')(function* (input: PutManifestInput) {
  const { repository, reference, digest, bytes, manifest, tags, credentialId, userAgent } = input;
  const key = dockerManifestKey(repository, digest, yield* (yield* Ids).uuid);
  const deadline =
    (yield* Clock.currentTimeMillis) + MAX_MANIFEST_WRITER_SECONDS * MILLIS_PER_SECOND;
  yield* d1('putManifest.queueObject', (binding) =>
    binding.prepare('INSERT INTO docker_object_deletions (object_key) VALUES (?)').bind(key).run(),
  );
  yield* writeBeforeDeadline(
    Effect.scoped(
      Effect.gen(function* () {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        });
        const readable = yield* fixedLengthBody(body, bytes.byteLength);
        return yield* ObjectStorage.use((storage) => storage.put(key, readable));
      }),
    ),
    deadline,
  ).pipe(Effect.onError(() => retireOwnObject(key)));
  // Push attempt, manifest row, descriptors, and tag move commit together so a
  // failure never leaves a manifest without its descriptors or a dangling tag.
  const pushAttemptId = yield* (yield* Ids).uuid;
  const requiredBlobs = [...new Set(requiredBlobDigests(manifest))];
  const children = childManifestDigests(manifest);
  const ids = yield* Ids;
  const tagEvents = yield* Effect.forEach(
    [...new Set(tags)],
    (tag) => Effect.map(ids.uuid, (id) => ({ id, tag })),
    { concurrency: 1 },
  );
  yield* d1('putManifest.batch', (binding) =>
    binding.batch([
      objectPublicationGuard(binding, key),
      ...referenceGuards(binding, repository, requiredBlobs, children),
      // The object becomes live in this batch: it leaves the queue with it.
      binding.prepare('DELETE FROM docker_object_deletions WHERE object_key = ?').bind(key),
      pushAttemptStatement(binding, {
        id: pushAttemptId,
        repository,
        reference,
        digest,
        credentialId,
      }),
      ...manifestStatements(binding, {
        repository,
        digest,
        manifest,
        size: bytes.byteLength,
        key,
        credentialId,
        pushAttemptId,
      }),
      ...tagStatements(binding, input, tagEvents),
    ]),
  ).pipe(
    Effect.catch((error: DatabaseError) =>
      Effect.gen(function* () {
        // Usually the batch rolled back as a whole, but a lost reply can hide a
        // commit, even one that lands after this point: the atomic claim
        // decides, and a batch that commits later finds its intent claimed.
        // A failed retirement leaves the key queued for the scheduled cleanup.
        yield* retireOwnObject(key);
        if (Schema.is(ObjectIntentLost)(refineIntentLoss(error))) {
          return yield* new ObjectIntentLost();
        }

        if (isRowTooBig(error)) {
          return yield* new ManifestMetadataTooLarge();
        }

        if (isGuardFailure(error)) {
          const blobs = yield* missingReferencedBlobs(repository, requiredBlobs);
          const manifests = yield* missingReferencedManifests(repository, manifest);
          if (blobs.length > 0 || manifests.length > 0) {
            return yield* new ManifestReferencesMissing({ blobs, manifests });
          }
        }

        return yield* error;
      }),
    ),
  );
  yield* bestEffortAudit(
    auditManifestPut({ repository, reference, digest, credentialId, userAgent }),
  );
});

/**
 * Missing Referenced Blobs, found with one query per chunk of digests.
 */
const missingReferencedBlobs = Effect.fnUntraced(function* (
  repository: string,
  digests: Array<string>,
) {
  const wanted = [...new Set(digests)];
  const found = new Set<string>();
  for (const chunk of Sql.chunk(wanted)) {
    const rows = yield* d1('missingReferencedBlobs.1', (binding) =>
      binding
        .prepare(
          `
        SELECT blob_digest
        FROM docker_repository_blobs
        WHERE repository_name = ? AND blob_digest IN (${chunk.map(() => '?').join(', ')})
      `,
        )
        .bind(repository, ...chunk)
        .all<{ blob_digest: string }>(),
    );
    for (const row of rows.results) {
      found.add(row.blob_digest);
    }
  }

  return wanted.filter((digest) => !found.has(digest));
});

/**
 * Missing Referenced Manifests, found with one query per chunk of digests.
 */
const missingReferencedManifests = Effect.fnUntraced(function* (
  repository: string,
  manifest: ParsedManifest,
) {
  const wanted = childManifestDigests(manifest);
  const found = new Set<string>();
  for (const chunk of Sql.chunk(wanted)) {
    const rows = yield* d1('missingReferencedManifests.1', (binding) =>
      binding
        .prepare(
          `
        SELECT digest
        FROM docker_manifests
        WHERE repository_name = ? AND deleted_at IS NULL AND digest IN (${chunk.map(() => '?').join(', ')})
      `,
        )
        .bind(repository, ...chunk)
        .all<{ digest: string }>(),
    );
    for (const row of rows.results) {
      found.add(row.digest);
    }
  }

  return wanted.filter((digest) => !found.has(digest));
});

/**
 * Resolves a live manifest row by digest or tag.
 */
const resolveManifest = Effect.fnUntraced(function* (
  repository: string,
  reference: ManifestReference,
) {
  if (reference.type === 'digest') {
    return yield* d1('resolveManifest.1', (binding) =>
      binding
        .prepare(
          `
      SELECT repository_name, digest, media_type, size, manifest_json, r2_key
      FROM docker_manifests
      WHERE repository_name = ? AND digest = ? AND deleted_at IS NULL
      `,
        )
        .bind(repository, reference.value)
        .first<ManifestRow>(),
    );
  }

  return yield* d1('resolveManifest.2', (binding) =>
    binding
      .prepare(
        `
      SELECT m.repository_name, m.digest, m.media_type, m.size, m.manifest_json, m.r2_key
      FROM docker_tags t
      INNER JOIN docker_manifests m
        ON m.repository_name = t.repository_name AND m.digest = t.manifest_digest
      WHERE t.repository_name = ? AND t.tag = ? AND m.deleted_at IS NULL
    `,
      )
      .bind(repository, reference.value)
      .first<ManifestRow>(),
  );
});

/**
 * Reads a manifest's exact bytes from R2, or null when the object is gone.
 */
const readManifestObject = Effect.fnUntraced(function* (row: ManifestRow) {
  return yield* ObjectStorage.use((storage) => storage.get(row.r2_key));
});

/**
 * Stamps a manifest as pulled, at most once an hour.
 */
const markManifestPulled = Effect.fnUntraced(function* (repository: string, digest: string) {
  yield* d1('handleGetManifest.1', (binding) =>
    binding
      .prepare(
        `
          UPDATE docker_manifests
          SET last_pulled_at = unixepoch()
          WHERE repository_name = ? AND digest = ?
            AND (last_pulled_at IS NULL OR last_pulled_at < unixepoch() - 3600)
        `,
      )
      .bind(repository, digest)
      .run(),
  );
});

/**
 * Removes a tag and returns the digest it pointed at in the same statement, or null when it did not
 * exist.
 */
const deleteTag = Effect.fnUntraced(function* (repository: string, tag: string) {
  const deleted = yield* d1('handleDeleteManifest.1', (binding) =>
    binding
      .prepare(
        'DELETE FROM docker_tags WHERE repository_name = ? AND tag = ? RETURNING manifest_digest',
      )
      .bind(repository, tag)
      .first<{ manifest_digest: string }>(),
  );
  return deleted?.manifest_digest ?? null;
});

/**
 * Soft-deletes a live manifest and removes every tag that points at it. Returns false when the
 * manifest is not live, and fails with `ManifestReferenced` while a live index names it: pulls of
 * that platform would fail, and the cleanup would delete its layers.
 */
const deleteManifest = Effect.fnUntraced(function* (repository: string, digest: string) {
  const [deleted] = yield* d1('handleDeleteManifest.2', (binding) =>
    binding.batch<{ digest: string }>([
      binding
        .prepare(
          `
            UPDATE docker_manifests SET deleted_at = unixepoch()
            WHERE repository_name = ?1 AND digest = ?2 AND deleted_at IS NULL
              AND NOT EXISTS (${LIVE_PARENTS_SQL})
            RETURNING digest
          `,
        )
        .bind(repository, digest),
      binding
        .prepare(
          `
            DELETE FROM docker_tags
            WHERE repository_name = ?1 AND manifest_digest = ?2
              AND EXISTS (
                SELECT 1 FROM docker_manifests
                WHERE repository_name = ?1 AND digest = ?2 AND deleted_at IS NOT NULL
              )
          `,
        )
        .bind(repository, digest),
    ]),
  );
  if (deleted?.results.length === 1) {
    return true;
  }

  const parents = yield* d1('handleDeleteManifest.3', (binding) =>
    binding
      .prepare(
        `
          ${LIVE_PARENTS_SQL}
            AND EXISTS (
              SELECT 1 FROM docker_manifests
              WHERE repository_name = ?1 AND digest = ?2 AND deleted_at IS NULL
            )
          LIMIT ?3
        `,
      )
      .bind(repository, digest, MAX_REPORTED_PARENTS)
      .all<{ digest: string }>(),
  );
  if (parents.results.length > 0) {
    return yield* new ManifestReferenced({ parents: parents.results.map((row) => row.digest) });
  }

  return false;
});

/**
 * Docker manifest storage: the D1 rows, R2 objects and audit trail behind manifest pushes, pulls
 * and deletes. The routes decide what a request means; this decides how it is stored.
 */
export class ManifestStore extends Context.Service<
  ManifestStore,
  {
    /**
     * Digests among `digests` that are not linked to the repository as blobs.
     */
    readonly missingBlobs: Provided<typeof missingReferencedBlobs>;

    /**
     * Child manifest digests of a manifest that the repository does not hold.
     */
    readonly missingManifests: Provided<typeof missingReferencedManifests>;

    /**
     * Stores a validated manifest and its tags, failing with `ManifestMetadataTooLarge` when D1
     * rejects the row as too big.
     */
    readonly put: Provided<typeof put>;

    /**
     * Looks up a live manifest by digest or tag.
     */
    readonly resolve: Provided<typeof resolveManifest>;

    /**
     * Reads a manifest's exact bytes, or null when the R2 object is gone.
     */
    readonly readObject: Provided<typeof readManifestObject>;

    /**
     * Stamps a manifest as pulled, at most once an hour.
     */
    readonly markPulled: Provided<typeof markManifestPulled>;

    /**
     * Removes a tag and returns the digest it pointed at, or null when it did not exist.
     */
    readonly deleteTag: Provided<typeof deleteTag>;

    /**
     * Soft-deletes a live manifest and its tags. Returns false when it is not live and fails with
     * `ManifestReferenced` while a live index names it.
     */
    readonly deleteManifest: Provided<typeof deleteManifest>;

    /**
     * Records a failed push in the ledger unless the repository does not exist.
     */
    readonly recordFailedPush: Provided<typeof recordFailedPush>;

    /**
     * Writes the audit row for a manifest pull.
     */
    readonly auditPull: Provided<typeof auditManifestPull>;

    /**
     * Writes the audit row for a manifest or tag delete.
     */
    readonly auditDelete: Provided<typeof auditManifestDelete>;
  }
>()('@tarlane/docker-registry/ManifestStore') {
  /**
   * Builds the service from the database, object storage and id source. Construction does no I/O
   * and starts no fibers.
   */
  static readonly layer: Layer.Layer<ManifestStore, never, Database | ObjectStorage | Ids> =
    Layer.effect(
      ManifestStore,
      Effect.gen(function* () {
        const context = yield* Effect.context<Database | ObjectStorage | Ids>();
        return ManifestStore.of({
          missingBlobs: (repository, digests) =>
            missingReferencedBlobs(repository, digests).pipe(Effect.provideContext(context)),
          missingManifests: (repository, manifest) =>
            missingReferencedManifests(repository, manifest).pipe(Effect.provideContext(context)),
          put: (input) => put(input).pipe(Effect.provideContext(context)),
          resolve: (repository, reference) =>
            resolveManifest(repository, reference).pipe(Effect.provideContext(context)),
          readObject: (row) => readManifestObject(row).pipe(Effect.provideContext(context)),
          markPulled: (repository, digest) =>
            markManifestPulled(repository, digest).pipe(Effect.provideContext(context)),
          deleteTag: (repository, tag) =>
            deleteTag(repository, tag).pipe(Effect.provideContext(context)),
          deleteManifest: (repository, digest) =>
            deleteManifest(repository, digest).pipe(Effect.provideContext(context)),
          recordFailedPush: (...args) =>
            recordFailedPush(...args).pipe(Effect.provideContext(context)),
          auditPull: (...args) => auditManifestPull(...args).pipe(Effect.provideContext(context)),
          auditDelete: (...args) =>
            auditManifestDelete(...args).pipe(Effect.provideContext(context)),
        });
      }),
    );
}

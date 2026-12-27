import type { ParsedManifest } from '@tarlane/oci';

import { parseDigest, parseReference, requiredBlobDigests } from '@tarlane/oci';
import { decodeManifestPayload } from '@tarlane/oci/effect';
import { ObjectStorage } from '@tarlane/storage';
import { runInBackground, userAgent } from '@tarlane/workers';
import { Effect, Schema } from 'effect';

import type { DockerRoute } from '../../runtime/http.ts';
import type { ManifestRow } from '../../storage/manifests/index.ts';
import type { ManifestReference } from './helpers.ts';

import { reauthorizeRequest } from '../../auth/challenge.ts';
import { authenticateIncomingBearer } from '../../auth/request-auth.ts';
import { readRequestBody } from '../../http/body.ts';
import { dockerHeaders, matchesDigest } from '../../http/headers.ts';
import { DockerConfig } from '../../runtime/config.ts';
import { DockerRegistryError, publicationRetryFailure } from '../../runtime/errors.ts';
import { webRequest } from '../../runtime/request.ts';
import { ManifestStore } from '../../storage/manifests/index.ts';
import { digestBytes } from '../../storage/objects/blobs.ts';
import { ensureDockerRepository } from '../../storage/uploads/index.ts';
import { matchManifestPath } from '../path.ts';
import {
  acceptsManifest,
  bodyMediaTypeMatches,
  invalidPushReference,
  manifestPushedResponse,
  manifestUnknown,
  requestedTags,
} from './helpers.ts';

/**
 * Credential resolved while handling a push, shared so a failed-push record does not authenticate
 * the bearer a second time.
 */
type ResolvedPushCredential = {
  /**
   * Credential id once the push authenticated, null for anonymous pushes, or undefined when the
   * push failed before authentication ran.
   */
  credentialId: string | null | undefined;
};

/**
 * Message for a manifest that references blobs the repository does not hold.
 */
const UNKNOWN_BLOBS_MESSAGE = 'manifest references unknown blobs';

/**
 * Message for a manifest that references child manifests the repository does not hold.
 */
const UNKNOWN_CHILD_MANIFESTS_MESSAGE = 'manifest references unknown child manifests';

/**
 * Structural check for registry errors raised inside manifest handlers.
 */
const isDockerRegistryError = Schema.is(DockerRegistryError);

/**
 * Docker manifest read and write routes.
 */
export const manifestRoute: DockerRoute = (method, path) => {
  const match = matchManifestPath(path);
  if (match === null) {
    return null;
  }

  if (method === 'PUT') {
    return handlePutManifest(match.repository, match.reference);
  }

  if (method === 'GET' || method === 'HEAD') {
    return handleGetManifest(match.repository, match.reference);
  }

  if (method === 'DELETE') {
    return handleDeleteManifest(match.repository, match.reference);
  }

  return null;
};

/**
 * Handles a manifest push.
 *
 * Failed attempts are recorded in the push ledger as background work without changing the response
 * the client receives.
 */
const handlePutManifest = Effect.fnUntraced(function* (repository: string, referenceValue: string) {
  const resolved: ResolvedPushCredential = { credentialId: undefined };
  return yield* putManifest(repository, referenceValue, resolved).pipe(
    Effect.tapError((error) =>
      runInBackground(
        recordFailedPush(repository, referenceValue, error, resolved.credentialId).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning('docker failed push record write failed', cause).pipe(
              Effect.annotateLogs({ event: 'docker.manifest.push_record_failed' }),
            ),
          ),
        ),
      ),
    ),
  );
});

/**
 * Validates a pushed manifest and hands it to the manifest store.
 */
const putManifest = Effect.fnUntraced(function* (
  repository: string,
  referenceValue: string,
  resolved: ResolvedPushCredential,
) {
  const request = yield* webRequest;
  const store = yield* ManifestStore;
  const reference = parseReference(referenceValue);
  if (reference === null) {
    return yield* invalidPushReference(referenceValue);
  }

  const bytes = yield* readManifestBody();
  if (bytes === null) {
    return yield* DockerRegistryError.create(
      413,
      'MANIFEST_INVALID',
      'manifest exceeds configured maximum size',
    );
  }

  const digest = yield* verifyPushedDigest(reference, bytes);
  const tags = yield* requestedTags(reference, new URL(request.url).searchParams.getAll('tag'));
  const parsed = yield* decodePushedManifest(request, bytes);
  yield* requireReferencedContent(repository, parsed);

  const bearer = yield* authenticateIncomingBearer;
  const credentialId = bearer?.credentialId ?? null;
  resolved.credentialId = credentialId;
  yield* reauthorizeRequest;
  yield* ensureDockerRepository(repository);
  yield* store
    .put({
      repository,
      reference: reference.value,
      digest,
      bytes,
      manifest: parsed,
      tags,
      credentialId,
      userAgent: userAgent(request),
    })
    .pipe(
      Effect.catchTags({
        ManifestMetadataTooLarge: () =>
          DockerRegistryError.create(
            413,
            'MANIFEST_INVALID',
            'manifest metadata exceeds the storage row limit',
          ),
        // Garbage collection removed a referenced blob or manifest after the
        // check above; the publication batch refused to store the manifest.
        ManifestReferencesMissing: (error) =>
          DockerRegistryError.create(
            400,
            'MANIFEST_BLOB_UNKNOWN',
            error.blobs.length > 0 ? UNKNOWN_BLOBS_MESSAGE : UNKNOWN_CHILD_MANIFESTS_MESSAGE,
            { detail: [...error.blobs, ...error.manifests] },
          ),
        // The request stalled past its object's deletion grace and the
        // scheduled cleanup retired the object first; a retry succeeds.
        ObjectIntentLost: () => publicationRetryFailure(),
      }),
    );

  return manifestPushedResponse({ repository, digest, parsed, reference, tags });
});

/**
 * Computes the digest of a pushed manifest and checks it against a digest reference. A push by
 * digest is verified with that digest's algorithm; a tag push uses the canonical sha256.
 */
const verifyPushedDigest = Effect.fnUntraced(function* (
  reference: ManifestReference,
  bytes: Uint8Array,
) {
  const algorithm =
    reference.type === 'digest' ? (parseDigest(reference.value)?.algorithm ?? 'sha256') : 'sha256';
  const digest = yield* digestBytes(bytes, algorithm);
  if (reference.type === 'digest' && reference.value !== digest) {
    return yield* DockerRegistryError.create(
      400,
      'DIGEST_INVALID',
      'manifest digest does not match request reference',
    );
  }

  return digest;
});

/**
 * Decodes a pushed manifest by its Content-Type and checks that the manifest's own `mediaType`
 * agrees with that header.
 */
const decodePushedManifest = Effect.fnUntraced(function* (request: Request, bytes: Uint8Array) {
  const contentType = request.headers.get('Content-Type') ?? '';
  const parsed = yield* decodeManifestPayload(contentType, bytes).pipe(
    Effect.mapError((error) => DockerRegistryError.create(400, 'MANIFEST_INVALID', error.message)),
  );
  if (!bodyMediaTypeMatches(parsed)) {
    return yield* DockerRegistryError.create(
      400,
      'MANIFEST_INVALID',
      'manifest mediaType does not match the Content-Type header',
    );
  }

  return parsed;
});

/**
 * Fails with 400 when a manifest references a blob or child manifest the repository does not hold
 * yet. The detail lists the missing digests.
 */
const requireReferencedContent = Effect.fnUntraced(function* (
  repository: string,
  parsed: ParsedManifest,
) {
  const store = yield* ManifestStore;
  const missingBlobs = yield* store.missingBlobs(repository, requiredBlobDigests(parsed));
  if (missingBlobs.length > 0) {
    return yield* DockerRegistryError.create(400, 'MANIFEST_BLOB_UNKNOWN', UNKNOWN_BLOBS_MESSAGE, {
      detail: missingBlobs,
    });
  }

  const missingManifests = yield* store.missingManifests(repository, parsed);
  if (missingManifests.length > 0) {
    return yield* DockerRegistryError.create(
      400,
      'MANIFEST_BLOB_UNKNOWN',
      UNKNOWN_CHILD_MANIFESTS_MESSAGE,
      {
        detail: missingManifests,
      },
    );
  }

  return undefined;
});

/**
 * Records a failed push in the ledger. The bearer is authenticated only when the push failed before
 * its credential was resolved.
 */
const recordFailedPush = Effect.fnUntraced(function* (
  repository: string,
  reference: string,
  error: unknown,
  knownCredentialId: string | null | undefined,
) {
  const store = yield* ManifestStore;
  const credentialId =
    knownCredentialId !== undefined
      ? knownCredentialId
      : ((yield* authenticateIncomingBearer)?.credentialId ?? null);
  const code = isDockerRegistryError(error) ? error.code : 'UNKNOWN';
  const message = isDockerRegistryError(error) ? error.message : 'internal registry error';
  yield* store.recordFailedPush(repository, reference, code, message, credentialId);
});

/**
 * Deletes a manifest or a tag when registry deletes are enabled.
 */
const handleDeleteManifest = Effect.fnUntraced(function* (
  repository: string,
  referenceValue: string,
) {
  const { enableDelete } = yield* DockerConfig;
  if (!enableDelete) {
    return yield* DockerRegistryError.create(405, 'UNSUPPORTED', 'manifest delete is disabled');
  }

  const reference = parseReference(referenceValue);
  if (reference === null) {
    return yield* manifestUnknown();
  }

  const store = yield* ManifestStore;
  if (reference.type === 'tag') {
    const digest = yield* store.deleteTag(repository, reference.value);
    if (digest === null) {
      return yield* manifestUnknown();
    }

    yield* bestEffortDeleteAudit(
      auditManifestDelete(repository, reference.value, digest, 'docker_tag'),
    );
    return new Response(null, { status: 202, headers: dockerHeaders() });
  }

  const deleted = yield* store
    .deleteManifest(repository, reference.value)
    .pipe(
      Effect.catchTag('ManifestReferenced', ({ parents }) =>
        DockerRegistryError.create(
          409,
          'DENIED',
          'manifest is part of an index in this repository; delete the index first',
          { detail: parents },
        ),
      ),
    );
  if (!deleted) {
    return yield* manifestUnknown();
  }

  yield* bestEffortDeleteAudit(
    auditManifestDelete(repository, reference.value, reference.value, 'docker_manifest'),
  );

  return new Response(null, { status: 202, headers: dockerHeaders() });
});

/**
 * Runs the audit write of a delete after the delete committed. Like the push audit it is best
 * effort: a failure is logged and never turns a delete that happened into a 500 (a retry would only
 * answer 404).
 */
function bestEffortDeleteAudit<E, R>(audit: Effect.Effect<void, E, R>) {
  return audit.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning('docker delete audit write failed', cause).pipe(
        Effect.annotateLogs({ event: 'docker.audit.write_failed' }),
      ),
    ),
  );
}

/**
 * Writes the audit row for a manifest or tag delete on behalf of the request's bearer.
 */
const auditManifestDelete = Effect.fnUntraced(function* (
  repository: string,
  reference: string,
  digest: string | null,
  targetType: 'docker_manifest' | 'docker_tag',
) {
  const request = yield* webRequest;
  const store = yield* ManifestStore;
  const bearer = yield* authenticateIncomingBearer;
  yield* store.auditDelete(
    repository,
    reference,
    digest,
    targetType,
    bearer?.credentialId ?? null,
    userAgent(request),
  );
});

/**
 * Serves a manifest's bytes for GET and its headers for HEAD.
 */
const handleGetManifest = Effect.fnUntraced(function* (repository: string, referenceValue: string) {
  const request = yield* webRequest;
  const store = yield* ManifestStore;
  const reference = parseReference(referenceValue);
  if (reference === null) {
    return yield* manifestUnknown();
  }

  const row = yield* store.resolve(repository, reference);
  // Digest references are content-addressed, so they are served regardless of
  // Accept; only tag resolution negotiates on media type.
  if (
    row === null ||
    (reference.type === 'tag' && !acceptsManifest(request.headers.get('Accept'), row.media_type))
  ) {
    return yield* manifestUnknown();
  }

  const headers = dockerHeaders({
    'Cache-Control': 'private, no-cache',
    'Docker-Content-Digest': row.digest,
    ETag: `"${row.digest}"`,
    Vary: 'Accept, Authorization',
  });
  const unchanged = matchesDigest(request.headers, row.digest);
  // A stale D1 row alone must never validate missing content. Avoid opening a body
  // on R2 for either metadata-only response.
  let body: ReadableStream | null = null;
  if (unchanged || request.method === 'HEAD') {
    const storage = yield* ObjectStorage;
    if ((yield* storage.head(row.r2_key)) === null) {
      return yield* manifestUnknown();
    }

    if (unchanged) {
      return new Response(null, { status: 304, headers });
    }
  } else {
    const object = yield* store.readObject(row);
    if (object === null) {
      return yield* manifestUnknown();
    }

    body = object.body;
  }

  // Clients check a tag with HEAD without pulling anything, so only GET counts as a pull.
  if (request.method === 'GET') {
    yield* recordManifestPull(repository, reference.value, row);
  }

  headers.set('Content-Length', String(row.size));
  headers.set('Content-Type', row.media_type);
  return new Response(body, { status: 200, headers });
});

/**
 * Stamps a served manifest as pulled and writes the audit row, after the response so it never slows
 * a pull.
 */
const recordManifestPull = Effect.fnUntraced(function* (
  repository: string,
  reference: string,
  row: ManifestRow,
) {
  const request = yield* webRequest;
  const store = yield* ManifestStore;
  yield* runInBackground(
    Effect.gen(function* () {
      yield* store.markPulled(repository, row.digest);
      const bearer = yield* authenticateIncomingBearer;
      yield* store.auditPull(
        repository,
        reference,
        row,
        bearer?.credentialId ?? null,
        userAgent(request),
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning('docker manifest pull bookkeeping failed', cause).pipe(
          Effect.annotateLogs({ event: 'docker.manifest.pull_bookkeeping_failed' }),
        ),
      ),
    ),
  );
});

/**
 * Reads the manifest body under the configured size cap.
 *
 * Returns null when the body is larger than the cap, whether declared via `Content-Length` or
 * discovered while streaming a chunked body.
 */
const readManifestBody = Effect.fnUntraced(function* () {
  const request = yield* webRequest;
  const { maxManifestBytes: limit } = yield* DockerConfig;
  return yield* readRequestBody(request, limit).pipe(
    Effect.catchTags({
      BodyTooLarge: () => Effect.succeed(null),
      BodyUnreadable: () =>
        DockerRegistryError.create(400, 'MANIFEST_INVALID', 'manifest body could not be read'),
    }),
  );
});

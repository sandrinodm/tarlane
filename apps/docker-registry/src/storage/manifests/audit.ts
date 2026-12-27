import { Ids } from '@tarlane/crypto';
import { Database } from '@tarlane/db/d1';
import { Effect } from 'effect';

import type { ManifestRow } from './statements.ts';

import { truncatePushAttemptText } from '../uploads/errors.ts';
import { auditActorType } from './statements.ts';

/**
 * Positional argument tuple for {@link recordFailedPush}.
 */
export type RecordFailedPushArgs = [
  repository: string,
  reference: string,
  code: string,
  message: string,
  credentialId: string | null,
];

/**
 * Inputs for recording a manifest put audit event.
 */
export type AuditManifestPutInput = {
  /**
   * Repository name.
   */
  readonly repository: string;

  /**
   * Client-supplied reference.
   */
  readonly reference: string;

  /**
   * Committed manifest digest.
   */
  readonly digest: string;

  /**
   * Credential id that pushed, or null for anonymous pushes.
   */
  readonly credentialId: string | null;

  /**
   * Client `User-Agent` header.
   */
  readonly userAgent: string | null;
};

/**
 * Positional argument tuple for {@link auditManifestPull}.
 */
export type AuditManifestPullArgs = [
  repository: string,
  requestedReference: string,
  row: ManifestRow,
  credentialId: string | null,
  userAgent: string | null,
];

/**
 * Positional argument tuple for {@link auditManifestDelete}.
 */
export type AuditManifestDeleteArgs = [
  repository: string,
  reference: string,
  digest: string | null,
  targetType: 'docker_manifest' | 'docker_tag',
  credentialId: string | null,
  userAgent: string | null,
];

/**
 * Runs one raw D1 statement through the Database service.
 */
export function d1<A>(operation: string, run: (binding: D1Database) => PromiseLike<A>) {
  return Database.use((database) => database.d1(`dockerManifests.${operation}`, run));
}

/**
 * Runs an audit write after a committed push; a failure is logged and never fails the push or
 * records a failed attempt for it.
 */
export function bestEffortAudit<E, R>(audit: Effect.Effect<void, E, R>) {
  return audit.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning('docker push audit write failed', cause).pipe(
        Effect.annotateLogs({ event: 'docker.audit.write_failed' }),
      ),
    ),
  );
}

/**
 * Records a failed manifest push attempt for the push ledger.
 *
 * Skipped when the repository does not exist yet, so a rejected push never creates a repository.
 */
export const recordFailedPush = Effect.fnUntraced(function* (...args: RecordFailedPushArgs) {
  const [repository, reference, code, message, credentialId] = args;
  const attemptId = yield* (yield* Ids).uuid;
  yield* d1('recordFailedPush.1', (binding) =>
    binding
      .prepare(
        `
      INSERT INTO docker_push_attempts (
        id,
        repository_name,
        credential_id,
        reference,
        status,
        error_code,
        error_message,
        started_at,
        finished_at
      )
      SELECT ?, name, ?, ?, 'failed', ?, ?, unixepoch(), unixepoch()
      FROM docker_repositories
      WHERE name = ?
    `,
      )
      .bind(
        attemptId,
        credentialId,
        truncatePushAttemptText(reference),
        code,
        truncatePushAttemptText(message),
        repository,
      )
      .run(),
  );
});

/**
 * Writes the audit row for a manifest put.
 */
export const auditManifestPut = Effect.fnUntraced(function* (input: AuditManifestPutInput) {
  const { repository, reference, digest, credentialId, userAgent } = input;
  const auditId = yield* (yield* Ids).uuid;
  yield* d1('auditManifestPut.1', (binding) =>
    binding
      .prepare(
        `
      INSERT INTO audit_logs (
        id,
        event_type,
        actor_type,
        actor_token_kind,
        actor_token_ref,
        target_type,
        target_id,
        artifact_kind,
        artifact_name,
        artifact_reference,
        user_agent,
        payload_json
      )
      VALUES (?, 'docker.manifest.put', ?, 'docker', ?, 'docker_manifest', ?, 'docker_image', ?, ?, ?, ?)
    `,
      )
      .bind(
        auditId,
        auditActorType(credentialId),
        credentialId,
        digest,
        repository,
        reference,
        userAgent,
        JSON.stringify({ digest }),
      )
      .run(),
  );
});

/**
 * Writes the audit row for a manifest pull.
 */
export const auditManifestPull = Effect.fnUntraced(function* (...args: AuditManifestPullArgs) {
  const [repository, requestedReference, row, credentialId, userAgent] = args;
  const auditId = yield* (yield* Ids).uuid;
  yield* d1('auditManifestPull.1', (binding) =>
    binding
      .prepare(
        `
      INSERT INTO audit_logs (
        id,
        event_type,
        actor_type,
        actor_token_kind,
        actor_token_ref,
        target_type,
        target_id,
        artifact_kind,
        artifact_name,
        artifact_reference,
        user_agent,
        payload_json
      )
      VALUES (?, 'docker.manifest.pull', ?, 'docker', ?, 'docker_manifest', ?, 'docker_image', ?, ?, ?, ?)
    `,
      )
      .bind(
        auditId,
        auditActorType(credentialId),
        credentialId,
        row.digest,
        repository,
        requestedReference,
        userAgent,
        JSON.stringify({ digest: row.digest, requestedReference, mediaType: row.media_type }),
      )
      .run(),
  );
});

/**
 * Writes the audit row for a manifest or tag delete.
 */
export const auditManifestDelete = Effect.fnUntraced(function* (...args: AuditManifestDeleteArgs) {
  const [repository, reference, digest, targetType, credentialId, userAgent] = args;
  const auditId = yield* (yield* Ids).uuid;
  yield* d1('auditManifestDelete.1', (binding) =>
    binding
      .prepare(
        `
      INSERT INTO audit_logs (
        id,
        event_type,
        actor_type,
        actor_token_kind,
        actor_token_ref,
        target_type,
        target_id,
        artifact_kind,
        artifact_name,
        artifact_reference,
        user_agent,
        payload_json
      )
      VALUES (?, 'docker.manifest.delete', ?, 'docker', ?, ?, ?, 'docker_image', ?, ?, ?, ?)
    `,
      )
      .bind(
        auditId,
        auditActorType(credentialId),
        credentialId,
        targetType,
        digest ?? reference,
        repository,
        reference,
        userAgent,
        JSON.stringify({ digest, reference }),
      )
      .run(),
  );
});

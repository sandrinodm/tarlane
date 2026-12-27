import type { DatabaseError } from '@tarlane/db/d1';
import type { ParsedManifest } from '@tarlane/oci';

import { DOCKER_MANIFEST_REFERENCES_CONSTRAINT } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';

import { projectManifest } from './projection.ts';

/**
 * Columns of a stored manifest row that reads need.
 */
export type ManifestRow = {
  /**
   * Repository name value.
   */
  repository_name: string;

  /**
   * Digest value.
   */
  digest: string;

  /**
   * Media type value.
   */
  media_type: string;

  /**
   * Size value.
   */
  size: number;

  /**
   * Manifest json value.
   */
  manifest_json: string;

  /**
   * R2 key value.
   */
  r2_key: string;
};

/**
 * Everything needed to store a validated, pushed manifest.
 */
export type PutManifestInput = {
  /**
   * Repository the manifest is pushed to.
   */
  repository: string;

  /**
   * The reference exactly as the client pushed it, recorded in the push ledger.
   */
  reference: string;

  /**
   * Verified digest of `bytes`.
   */
  digest: string;

  /**
   * The exact manifest bytes, stored in R2.
   */
  bytes: Uint8Array;

  /**
   * The parsed manifest, whose descriptors are indexed.
   */
  manifest: ParsedManifest;

  /**
   * Tags the push moves to this manifest.
   */
  tags: ReadonlyArray<string>;

  /**
   * Credential that pushed, or null for anonymous pushes.
   */
  credentialId: string | null;

  /**
   * Client `User-Agent`, recorded in the audit rows.
   */
  userAgent: string | null;
};

/**
 * Inputs for building the D1 statements that insert a manifest row and its descriptors.
 */
export type ManifestStatementsInput = {
  /**
   * Repository name.
   */
  readonly repository: string;

  /**
   * Manifest digest.
   */
  readonly digest: string;

  /**
   * Parsed manifest body and descriptors.
   */
  readonly manifest: ParsedManifest;

  /**
   * Manifest byte length.
   */
  readonly size: number;

  /**
   * R2 key where the manifest bytes were written.
   */
  readonly key: string;

  /**
   * Credential id that pushed, or null for anonymous pushes.
   */
  readonly credentialId: string | null;

  /**
   * Push attempt id linking this manifest write to the push ledger.
   */
  readonly pushAttemptId: string;
};

/**
 * Inputs for recording a completed manifest push attempt.
 */
export type PushAttemptStatementInput = {
  /**
   * Push attempt UUID.
   */
  readonly id: string;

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
};

/**
 * The audit actor type of a write: `token` when a credential made it, `anonymous` otherwise.
 */
export function auditActorType(credentialId: string | null): 'anonymous' | 'token' {
  return credentialId === null ? 'anonymous' : 'token';
}

/**
 * Digests of the child manifests a manifest names, without its subject.
 */
export function childManifestDigests(manifest: ParsedManifest): Array<string> {
  return [
    ...new Set(
      manifest.descriptors
        .filter((item) => item.targetKind === 'manifest' && item.purpose !== 'subject')
        .map((item) => item.targetDigest),
    ),
  ];
}

/**
 * Statements that make the publication batch fail when a referenced blob link or child manifest is
 * gone. They run inside the batch, ahead of the manifest row, so garbage collection cannot remove a
 * reference between validation and publication: D1 runs the batch as one transaction. A guard
 * inserts into `docker_publication_guards`, whose CHECK rejects every row, only when the count of
 * references found is short; the failure names the constraint.
 */
export function referenceGuards(
  binding: D1Database,
  repository: string,
  blobs: ReadonlyArray<string>,
  children: ReadonlyArray<string>,
): Array<D1PreparedStatement> {
  /**
   * One guard statement for a chunk of distinct digests.
   */
  const guard = (reference: 'blobs' | 'manifests', from: string, digests: ReadonlyArray<string>) =>
    binding
      .prepare(
        `
        INSERT INTO docker_publication_guards (reference)
        SELECT ?
        WHERE (SELECT COUNT(*) FROM ${from} IN (${digests.map(() => '?').join(', ')})) < ?
      `,
      )
      .bind(reference, repository, ...digests, digests.length);
  return [
    ...Sql.chunk(blobs).map((digests) =>
      guard('blobs', 'docker_repository_blobs WHERE repository_name = ? AND blob_digest', digests),
    ),
    ...Sql.chunk(children).map((digests) =>
      guard(
        'manifests',
        'docker_manifests WHERE repository_name = ? AND deleted_at IS NULL AND digest',
        digests,
      ),
    ),
  ];
}

/**
 * Detects the failure of a reference guard in a batch by the name of the constraint that rejected
 * it.
 */
export function isGuardFailure(error: DatabaseError): boolean {
  let current: unknown = error.cause;
  while (current instanceof Error) {
    if (current.message.includes(DOCKER_MANIFEST_REFERENCES_CONSTRAINT)) {
      return true;
    }

    current = current.cause;
  }

  return false;
}

/**
 * Detects D1 rejections caused by an oversized string or row.
 */
export function isRowTooBig(error: DatabaseError): boolean {
  let current: unknown = error.cause;
  while (current instanceof Error) {
    const message = current.message.toLowerCase();
    if (
      message.includes('too big') ||
      message.includes('string or blob') ||
      message.includes('too large')
    ) {
      return true;
    }

    current = current.cause;
  }

  return false;
}

/**
 * Builds the statements that store a manifest row and replace its descriptors.
 */
export function manifestStatements(
  binding: D1Database,
  params: ManifestStatementsInput,
): Array<D1PreparedStatement> {
  const { repository, digest, manifest, size, key, credentialId, pushAttemptId } = params;
  return [
    binding
      .prepare(
        `
      INSERT INTO docker_manifests (
        repository_name,
        digest,
        media_type,
        size,
        manifest_json,
        r2_key,
        pushed_by_credential_id,
        push_attempt_id
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(repository_name, digest) DO UPDATE SET
        media_type = excluded.media_type,
        size = excluded.size,
        manifest_json = excluded.manifest_json,
        r2_key = excluded.r2_key,
        pushed_by_credential_id = excluded.pushed_by_credential_id,
        push_attempt_id = excluded.push_attempt_id,
        deleted_at = NULL
    `,
      )
      .bind(
        repository,
        digest,
        manifest.mediaType,
        size,
        JSON.stringify(projectManifest(manifest.json)),
        key,
        credentialId,
        pushAttemptId,
      ),
    binding
      .prepare(
        'DELETE FROM docker_manifest_descriptors WHERE repository_name = ? AND manifest_digest = ?',
      )
      .bind(repository, digest),
    ...manifest.descriptors.map((descriptor) =>
      binding
        .prepare(
          `
        INSERT INTO docker_manifest_descriptors (
          repository_name,
          manifest_digest,
          target_kind,
          target_digest,
          purpose,
          position,
          size,
          media_type,
          artifact_type,
          platform_json
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        )
        .bind(
          repository,
          digest,
          descriptor.targetKind,
          descriptor.targetDigest,
          descriptor.purpose,
          descriptor.position,
          descriptor.size,
          descriptor.mediaType,
          descriptor.artifactType,
          descriptor.platformJson,
        ),
    ),
  ];
}

/**
 * Builds the statement recording a completed manifest push attempt.
 */
export function pushAttemptStatement(
  binding: D1Database,
  params: PushAttemptStatementInput,
): D1PreparedStatement {
  const { id, repository, reference, digest, credentialId } = params;
  return binding
    .prepare(
      `
      INSERT INTO docker_push_attempts (
        id,
        repository_name,
        credential_id,
        reference,
        status,
        manifest_digest,
        started_at,
        finished_at
      )
      VALUES (?, ?, ?, ?, 'manifest_active', ?, unixepoch(), unixepoch())
    `,
    )
    .bind(id, repository, credentialId, reference, digest);
}

/**
 * Records each changed tag's current digest before updating its pointer in the same batch.
 */
export function tagStatements(
  binding: D1Database,
  input: PutManifestInput,
  tagEvents: ReadonlyArray<{ id: string; tag: string }>,
): Array<D1PreparedStatement> {
  if (tagEvents.length === 0) {
    return [];
  }

  const { repository, digest, credentialId, userAgent } = input;
  const events = JSON.stringify(tagEvents);
  return [
    binding
      .prepare(`
      WITH incoming AS (
        SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.tag') AS tag
        FROM json_each(?1)
      )
      INSERT INTO audit_logs (
        id, event_type, actor_type, actor_token_kind, actor_token_ref,
        target_type, target_id, artifact_kind, artifact_name, artifact_reference,
        user_agent, payload_json
      )
      SELECT incoming.id,
        CASE WHEN t.manifest_digest IS NULL THEN 'docker.tag.create' ELSE 'docker.tag.update' END,
        ?2, 'docker', ?3, 'docker_tag', ?4 || ':' || incoming.tag, 'docker_image', ?4, incoming.tag,
        ?5, json_object('digest', ?6, 'previousDigest', t.manifest_digest)
      FROM incoming
      LEFT JOIN docker_tags t ON t.repository_name = ?4 AND t.tag = incoming.tag
      WHERE t.manifest_digest IS NOT ?6
    `)
      .bind(events, auditActorType(credentialId), credentialId, repository, userAgent, digest),
    binding
      .prepare(`
      INSERT INTO docker_tags (repository_name, tag, manifest_digest)
      SELECT ?1, json_extract(value, '$.tag'), ?2 FROM json_each(?3) WHERE true
      ON CONFLICT(repository_name, tag) DO UPDATE SET
        manifest_digest = excluded.manifest_digest,
        updated_at = unixepoch()
    `)
      .bind(repository, digest, events),
  ];
}

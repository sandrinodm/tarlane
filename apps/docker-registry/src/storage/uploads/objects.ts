import { Database } from '@tarlane/db/d1';
import { Effect } from 'effect';

/**
 * Namespace reserved for temporary Docker upload objects in the shared bucket.
 */
export const UPLOAD_OBJECT_PREFIX = 'docker/uploads/';

/**
 * Key limit per R2 list or delete call.
 */
const UPLOAD_OBJECT_PAGE_KEYS = 1000;

/**
 * SQL key range for temporary uploads. Pass a fixed SQL expression for the key.
 */
export function uploadNamespaceSql(key: string): string {
  return `(${key} >= '${UPLOAD_OBJECT_PREFIX}' AND ${key} < 'docker/uploads0')`;
}

/**
 * SQL predicate protecting active session keys, including shared legacy chunks.
 */
export function noActiveUploadReferenceSql(key: string): string {
  return `
    NOT EXISTS (
      SELECT 1 FROM docker_uploads referencing_session
      WHERE referencing_session.r2_key = ${key}
        AND referencing_session.status IN ('started', 'receiving')
    )
    AND NOT EXISTS (
      SELECT 1 FROM docker_upload_chunk_objects recorded_chunk
      JOIN docker_uploads chunk_owner ON chunk_owner.id = recorded_chunk.upload_id
      WHERE recorded_chunk.object_key = ${key} AND chunk_owner.status IN ('started', 'receiving')
    )
  `;
}

/**
 * SQL predicate protecting keys used by active uploads, blobs, or manifests.
 */
export function noObjectReferenceSql(key: string): string {
  return `
    NOT EXISTS (SELECT 1 FROM docker_manifests m WHERE m.r2_key = ${key})
    AND NOT EXISTS (SELECT 1 FROM docker_blobs b WHERE b.r2_key = ${key})
    AND ${noActiveUploadReferenceSql(key)}
  `;
}

/**
 * Finds unreferenced upload keys in R2-sized pages. New writes use a fresh key, so once a legacy
 * key has no active owner it cannot gain a new reference.
 */
export const unreferencedUploadObjects = Effect.fn('dockerUploads.unreferencedUploadObjects')(
  function* (candidates: ReadonlyArray<string>) {
    const keys = [...new Set(candidates.filter((key) => key.startsWith(UPLOAD_OBJECT_PREFIX)))];
    if (keys.length === 0) {
      return new Set<string>();
    }

    const pages = objectKeyPages(keys);
    const database = yield* Database;
    const results = yield* database.d1('dockerUploads.unreferencedObjects', (d1) =>
      d1.batch<{ object_key: string }>(
        pages.map((page) =>
          d1
            .prepare(`
          SELECT candidate.value AS object_key FROM json_each(?) candidate
          WHERE ${uploadNamespaceSql('candidate.value')}
            AND ${noObjectReferenceSql('candidate.value')}
        `)
            .bind(JSON.stringify(page)),
        ),
      ),
    );
    return new Set(results.flatMap((result) => result.results.map((row) => row.object_key)));
  },
);

/**
 * Splits keys into pages that fit both an R2 delete and a D1 reference check.
 */
export function objectKeyPages(keys: ReadonlyArray<string>): Array<Array<string>> {
  return Array.from({ length: Math.ceil(keys.length / UPLOAD_OBJECT_PAGE_KEYS) }, (_, index) =>
    keys.slice(index * UPLOAD_OBJECT_PAGE_KEYS, (index + 1) * UPLOAD_OBJECT_PAGE_KEYS),
  );
}

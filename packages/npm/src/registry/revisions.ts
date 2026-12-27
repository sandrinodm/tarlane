import type { DatabaseClient } from '@tarlane/db/d1';

import { Ids, toHex } from '@tarlane/crypto';
import { NPM_REVISION_GUARD_CONSTRAINT } from '@tarlane/db';
import { sql, isNamedConstraintViolation } from '@tarlane/db/sql';
import { Effect } from 'effect';
import { isSqlError } from 'effect/sql/SqlError';

/**
 * Random bytes in the opaque suffix of a package revision.
 */
const REVISION_SUFFIX_BYTES = 8;

/**
 * Extracts the monotonic generation of a package revision.
 */
const GENERATION = /^(\d+)-/u;

/**
 * Advances the generation and gives each writer a fresh suffix.
 */
export const nextMetadataRevision = Effect.fn('Npm.nextMetadataRevision')(function* (
  current: string | null,
) {
  const next = Number(GENERATION.exec(current ?? '')?.[1] ?? '0') + 1;
  const ids = yield* Ids;
  const suffix = toHex(yield* ids.randomBytes(REVISION_SUFFIX_BYTES));
  return `${Number.isSafeInteger(next) ? next : 1}-${suffix}`;
});

/**
 * SQL for the next revision of the `npm_packages` row being updated, for updates that did not read
 * the row first.
 */
export const nextRevisionInPlace = sql`(CAST(substr("metadata_rev", 1, instr("metadata_rev", '-') - 1) AS INTEGER) + 1) || '-' || lower(hex(randomblob(8)))`;

/**
 * SQL for the revision of an `npm_packages` row that is given a visibility. Only a real change gets
 * a new revision, which announces it on the change feed.
 */
export function revisionForVisibility(visibility: 'public' | 'private') {
  return sql`CASE WHEN "visibility" <> ${visibility} THEN ${nextRevisionInPlace} ELSE "metadata_rev" END`;
}

/**
 * Only snapshot conflicts are retriable. Preserve ordinary SQL failures.
 */
export function isRevisionConflict(error: unknown): boolean {
  return isNamedConstraintViolation(
    isSqlError(error) ? error.reason.cause : error,
    NPM_REVISION_GUARD_CONSTRAINT,
  );
}

/**
 * A statement that aborts the whole `batch` unless the package still exists with the given
 * revision.
 */
export function revisionGuard(db: DatabaseClient, packageName: string, expectedRevision: string) {
  return db`INSERT INTO "npm_batch_guards" ("reason")
${sql`select 'revision' where not exists (select 1 from "npm_packages" where "npm_packages"."name" = ${packageName} and "npm_packages"."metadata_rev" = ${expectedRevision})`}`;
}

import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { Effect, Option } from 'effect';

import type { DockerRoute } from '../../runtime/http.ts';
import type {
  ReferrerAnnotations,
  ReferrerCandidate,
  ReferrerQueryInput,
  ReferrerRow,
} from './helpers.ts';

import { listHeaders } from '../../http/headers.ts';
import { clampPageSize } from '../../http/pagination.ts';
import { DockerRegistryError } from '../../runtime/errors.ts';
import { webRequest } from '../../runtime/request.ts';
import { loadAnnotationsFromObject } from '../../storage/manifests/projection.ts';
import { matchReferrersPath } from '../path.ts';
import {
  decodeInlineAnnotations,
  decodeStoredAnnotations,
  encodeReferrersIndex,
  parseCursor,
  parseLimit,
  referrersNextLink,
  toReferrerDescriptor,
  withinResponseBudget,
} from './helpers.ts';

/**
 * Maximum length-only candidate rows materialised by a single query.
 */
const MAX_CANDIDATE_ROWS = 64;

/**
 * Media type of an OCI image index, whose artifact type is omitted when unset.
 */
const OCI_INDEX_MEDIA_TYPE = 'application/vnd.oci.image.index.v1+json';

/**
 * Docker registry OCI referrers routes.
 */
export const referrerRoute: DockerRoute = (method, path) => {
  const match = method === 'GET' ? matchReferrersPath(path) : null;
  return match === null ? null : listReferrers(match.repository, match.digest);
};

/**
 * Lists manifests whose `subject` points at the requested digest, optionally filtered by
 * `artifactType`.
 */
const listReferrers = Effect.fnUntraced(function* (repository: string, digest: string | null) {
  if (digest === null) {
    return yield* DockerRegistryError.create(400, 'DIGEST_INVALID', 'invalid referrers digest');
  }

  const url = new URL((yield* webRequest).url);
  const { artifactTypeFilter, limit, cursor } = yield* readReferrersQuery(url);
  // One extra row tells whether a next page exists. The artifactType filter
  // runs in the query; the response byte budget may shorten `n`. The cursor
  // follows the last selected identity, including rows deleted before loading.
  const fetched = yield* queryReferrerCandidates({
    repository,
    digest,
    cursor,
    artifactType: artifactTypeFilter,
    limit,
  });
  const candidates = fetched.slice(0, limit);
  const selected = withinResponseBudget(candidates);
  const rows = yield* loadReferrerValues(repository, digest, artifactTypeFilter, selected);
  const annotations = yield* loadAnnotations(repository, digest, artifactTypeFilter, rows);
  // A row deleted or changed between the value and annotation queries is
  // skipped like one that vanished before loading, never returned without the
  // annotations it has; the cursor below still follows the selected rows.
  const descriptors = rows
    .filter((row) => !hasAnnotations(row) || annotations.has(row.digest))
    .map((row) => toReferrerDescriptor(row, annotations.get(row.digest)));
  const body = {
    schemaVersion: 2,
    mediaType: OCI_INDEX_MEDIA_TYPE,
    manifests: descriptors,
  };

  const headers = listHeaders(OCI_INDEX_MEDIA_TYPE);
  if (artifactTypeFilter !== null) {
    headers.set('OCI-Filters-Applied', 'artifactType');
  }

  const lastRow = selected.at(-1);
  // Advance past selected identities even when their rows disappeared. Otherwise
  // an empty page could hide later matches or repeat a vanished cursor forever.
  // A next page exists when rows were left for the budget or the query had one more.
  if ((fetched.length > limit || selected.length < candidates.length) && lastRow !== undefined) {
    headers.set(
      'Link',
      referrersNextLink({ repository, digest, artifactTypeFilter, limit, lastRow }),
    );
  }

  return new Response(encodeReferrersIndex(body), { status: 200, headers });
});

/**
 * Reads the `artifactType`, `n` and `last` query parameters of a referrers request. Fails with 400
 * for a page size or cursor that does not parse.
 */
const readReferrersQuery = Effect.fnUntraced(function* (url: URL) {
  const artifactTypeFilter = url.searchParams.get('artifactType');
  const requested = parseLimit(url.searchParams.get('n'));
  if (requested === 'invalid') {
    return yield* DockerRegistryError.create(
      400,
      'PAGINATION_NUMBER_INVALID',
      'invalid pagination number',
    );
  }

  const limit = clampPageSize(requested);
  const lastParam = url.searchParams.get('last');
  const cursor = lastParam === null ? null : parseCursor(lastParam);
  if (lastParam !== null && cursor === null) {
    return yield* DockerRegistryError.create(
      400,
      'PAGINATION_NUMBER_INVALID',
      'invalid pagination cursor',
    );
  }

  return { artifactTypeFilter, limit, cursor };
});

/**
 * Loads variable-length values only after their lengths have passed the page budget.
 */
const loadReferrerValues = Effect.fnUntraced(function* (
  repository: string,
  subject: string,
  artifactType: string | null,
  rows: ReadonlyArray<ReferrerCandidate>,
) {
  const database = yield* Database;
  const loaded: Array<ReferrerRow> = [];
  for (const chunk of Sql.chunk(rows)) {
    const result = yield* database.d1('dockerReferrers.values', (d1) =>
      d1
        .prepare(`
        SELECT m.digest, m.media_type, m.size, ${ARTIFACT_TYPE_SQL} AS artifact_type,
          json_type(m.manifest_json, '$.annotations') IS NOT NULL AS inline_annotations,
          COALESCE(json_extract(m.manifest_json, '$.annotationsInR2'), 0) AS r2_annotations,
          length(CAST(m.manifest_json AS BLOB)) AS json_length, m.r2_key, m.created_at
        FROM docker_manifests m
        WHERE m.repository_name = ?2 AND m.digest IN (SELECT json_extract(value, '$.digest') FROM json_each(?1))
        AND m.deleted_at IS NULL
          AND ${RESPONSE_BYTES_SQL} <= (SELECT json_extract(value, '$.response_bytes') FROM json_each(?1) WHERE json_extract(value, '$.digest') = m.digest)
          AND EXISTS (SELECT 1 FROM docker_manifest_descriptors d WHERE d.repository_name = m.repository_name
            AND d.manifest_digest = m.digest AND d.purpose = 'subject' AND d.target_digest = ?)
          AND (? IS NULL OR ${ARTIFACT_TYPE_SQL} = ?)
        ORDER BY m.created_at ASC, m.digest ASC
      `)
        .bind(JSON.stringify(chunk), repository, subject, artifactType, artifactType)
        .all<ReferrerRow>(),
    );
    loaded.push(...result.results);
  }

  return loaded;
});

/**
 * Loads the annotations of the rows that have any, for those rows only: inline ones with a query
 * per chunk of digests, R2 ones one object at a time.
 */
const loadAnnotations = Effect.fnUntraced(function* (
  repository: string,
  subject: string,
  artifactType: string | null,
  rows: ReadonlyArray<ReferrerRow>,
) {
  const annotations = new Map<string, ReferrerAnnotations>();
  const database = yield* Database;
  const inline = rows.filter((row) => row.inline_annotations === 1);
  for (const chunk of Sql.chunk(inline)) {
    const result = yield* database.d1('dockerReferrers.annotations', (d1) =>
      d1
        .prepare(
          `
            SELECT m.digest, json_extract(m.manifest_json, '$.annotations') AS annotations
            FROM docker_manifests m
            WHERE m.repository_name = ? AND m.r2_key IN (SELECT value FROM json_each(?))
              AND m.deleted_at IS NULL
              AND EXISTS (SELECT 1 FROM docker_manifest_descriptors d WHERE d.repository_name = m.repository_name
                AND d.manifest_digest = m.digest AND d.purpose = 'subject' AND d.target_digest = ?)
              AND (? IS NULL OR ${ARTIFACT_TYPE_SQL} = ?)
          `,
        )
        .bind(
          repository,
          JSON.stringify(chunk.map((row) => row.r2_key)),
          subject,
          artifactType,
          artifactType,
        )
        .all<{ digest: string; annotations: string | null }>(),
    );
    for (const row of result.results) {
      const parsed =
        row.annotations === null
          ? {}
          : Option.getOrElse(decodeInlineAnnotations(row.annotations), () => ({}));
      annotations.set(row.digest, parsed);
    }
  }

  for (const row of rows.filter((item) => item.r2_annotations === 1)) {
    const loaded: unknown = yield* loadAnnotationsFromObject(row.r2_key);
    // Only these rows need their object, so only they are left out when it is missing. Checking the
    // object of every referrer would cost one R2 read per row.
    if (loaded !== undefined) {
      annotations.set(
        row.digest,
        Option.getOrElse(decodeStoredAnnotations(loaded), () => ({})),
      );
    }
  }

  return annotations;
});

/**
 * Whether a referrer has annotations, stored inline or only in its R2 object.
 */
function hasAnnotations(row: ReferrerRow): boolean {
  return row.inline_annotations === 1 || row.r2_annotations === 1;
}

/**
 * SQL for a referrer's artifact type: the manifest's own `artifactType`, else the config media type
 * of a non-index manifest; empty strings count as unset.
 */
const ARTIFACT_TYPE_SQL = `COALESCE(
  NULLIF(json_extract(m.manifest_json, '$.artifactType'), ''),
  CASE WHEN m.media_type <> '${OCI_INDEX_MEDIA_TYPE}' THEN NULLIF(json_extract(m.manifest_json, '$.config.mediaType'), '') END
)`;

/**
 * SQL byte bound shared by selection and value loading, before strings cross D1.
 */
const RESPONSE_BYTES_SQL = `length(CAST(m.digest AS BLOB)) + length(CAST(m.r2_key AS BLOB))
            + 6 * (length(CAST(m.media_type AS BLOB)) + COALESCE(length(CAST(${ARTIFACT_TYPE_SQL} AS BLOB)), 0))
            + CASE
                WHEN COALESCE(json_extract(m.manifest_json, '$.annotationsInR2'), 0) = 1 THEN m.size
                WHEN json_type(m.manifest_json, '$.annotations') IS NOT NULL
                  THEN length(CAST(m.manifest_json AS BLOB))
                ELSE 0
              END`;

/**
 * Scans small batches of lengths until the requested page or byte budget fills. Each batch
 * continues after the `(created_at, digest)` of the previous batch's last row, so a row deleted
 * between two batches cannot end the page early.
 */
const queryReferrerCandidates = Effect.fnUntraced(function* ({
  repository,
  digest,
  cursor,
  artifactType,
  limit,
}: ReferrerQueryInput) {
  if (limit <= 0) {
    return [] as Array<ReferrerCandidate>;
  }

  const candidates: Array<ReferrerCandidate> = [];
  let position = cursor;
  while (candidates.length <= limit) {
    const batchLimit = Math.min(MAX_CANDIDATE_ROWS, limit + 1 - candidates.length);
    const page: Array<ReferrerCandidate> = yield* queryReferrers({
      repository,
      digest,
      cursor: position,
      artifactType,
      limit: batchLimit,
    });
    candidates.push(...page);
    if (
      page.length < batchLimit ||
      withinResponseBudget(candidates.slice(0, limit)).length < Math.min(candidates.length, limit)
    ) {
      break;
    }

    const last = page.at(-1);
    position = last === undefined ? position : { createdAt: last.created_at, digest: last.digest };
  }

  return candidates;
});

/**
 * Queries one page of referrers of a digest in `(created_at, digest)` order, starting after the
 * cursor when one is given.
 */
const queryReferrers = Effect.fnUntraced(function* ({
  repository,
  digest,
  cursor,
  artifactType,
  limit,
}: ReferrerQueryInput) {
  const database = yield* Database;
  const result = yield* database.d1('dockerReferrers.list', (d1) =>
    d1
      .prepare(
        `
          SELECT m.rowid AS row_id, m.created_at, m.digest,
            -- JSON escaping can expand one stored byte to six output bytes, so
            -- the stored media and artifact types count six times. The digest
            -- (hex, CHECK-constrained) needs no escaping, and the R2 key is not
            -- part of the response: it is read into memory once.
            ${RESPONSE_BYTES_SQL} AS response_bytes
          FROM docker_manifest_descriptors d
          INNER JOIN docker_manifests m
            ON m.repository_name = d.repository_name AND m.digest = d.manifest_digest
          WHERE d.repository_name = ?
            AND d.purpose = 'subject'
            AND d.target_digest = ?
            AND m.deleted_at IS NULL
            AND (? IS NULL OR m.created_at > ? OR (m.created_at = ? AND m.digest > ?))
            AND (? IS NULL OR ${ARTIFACT_TYPE_SQL} = ?)
          ORDER BY m.created_at ASC, m.digest ASC
          LIMIT ?
        `,
      )
      .bind(
        repository,
        digest,
        cursor?.createdAt ?? null,
        cursor?.createdAt ?? null,
        cursor?.createdAt ?? null,
        cursor?.digest ?? null,
        artifactType,
        artifactType,
        limit,
      )
      .all<ReferrerCandidate>(),
  );
  return result.results;
});

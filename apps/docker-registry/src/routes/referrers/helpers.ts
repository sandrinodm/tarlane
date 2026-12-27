import { Schema } from 'effect';

/**
 * OCI manifest annotations map: string keys to string values.
 */
export type ReferrerAnnotations = Record<string, string>;

/**
 * Referrer values fetched only after the length-only query budgets the page. Annotations are then
 * loaded for these selected rows only.
 */
export type ReferrerRow = {
  /**
   * Referrer manifest digest.
   */
  digest: string;

  /**
   * Referrer manifest media type.
   */
  media_type: string;

  /**
   * Referrer manifest size in bytes.
   */
  size: number;

  /**
   * Artifact type derived as the OCI distribution spec requires, or null.
   */
  artifact_type: string | null;

  /**
   * 1 when the stored projection holds the annotations inline.
   */
  inline_annotations: number;

  /**
   * 1 when the annotations are too large for the projection and live in R2.
   */
  r2_annotations: number;

  /**
   * UTF-8 byte length of the stored projection, an upper bound of the inline annotations (SQLite
   * `length()` of TEXT counts characters, so it is cast to BLOB).
   */
  json_length: number;

  /**
   * R2 key of the exact manifest bytes, read when annotations live in R2.
   */
  r2_key: string;

  /**
   * Creation time of the referrer manifest row, the primary keyset sort key.
   */
  created_at: number;
};

/**
 * Byte bound, immutable identity and sort key of one referrer. The only string is the digest, which
 * a CHECK constraint bounds to 135 bytes; no unbounded stored string crosses D1 before the page is
 * budgeted.
 */
export type ReferrerCandidate = {
  /**
   * Row id retained for diagnostics; value loading uses the immutable digest.
   */
  row_id: number;

  /**
   * Upper bound of the bytes the descriptor adds to the response.
   */
  response_bytes: number;

  /**
   * Creation time, the primary sort key.
   */
  created_at: number;

  /**
   * Manifest digest, the tie breaker.
   */
  digest: string;
};

/**
 * Keyset position of the last referrer on a page.
 */
export type ReferrerCursor = {
  /**
   * Creation time of the last returned manifest row.
   */
  createdAt: number;

  /**
   * Digest of the last returned manifest row, the tie breaker.
   */
  digest: string;
};

/**
 * Query parameters identifying a page of referrers to scan.
 */
export type ReferrerQueryInput = {
  /**
   * Repository owning the subject and referrers.
   */
  repository: string;

  /**
   * Subject manifest digest.
   */
  digest: string;

  /**
   * Exclusive keyset cursor, or null for the first page.
   */
  cursor: ReferrerCursor | null;

  /**
   * Optional artifactType filter.
   */
  artifactType: string | null;

  /**
   * Maximum number of rows requested.
   */
  limit: number;
};

/**
 * Inputs for constructing the `Link` header continuing a referrers page.
 */
export type NextLinkInput = {
  /**
   * Repository owning the referrers.
   */
  repository: string;

  /**
   * Subject manifest digest.
   */
  digest: string;

  /**
   * Active `artifactType` query filter, if any.
   */
  artifactTypeFilter: string | null;

  /**
   * Page size limit carried to the next page.
   */
  limit: number;

  /**
   * Last candidate selected on the current page.
   */
  lastRow: ReferrerCandidate;
};

/**
 * OCI descriptor returned for one referrer.
 */
export type ReferrerDescriptor = {
  /**
   * Referrer manifest media type.
   */
  mediaType: string;

  /**
   * Referrer manifest digest.
   */
  digest: string;

  /**
   * Referrer manifest size in bytes.
   */
  size: number;

  /**
   * Artifact type derived as the OCI distribution spec requires.
   */
  artifactType?: string;

  /**
   * Annotations copied from the referrer manifest.
   */
  annotations?: ReferrerAnnotations;
};

/**
 * Schema for OCI manifest annotations copied onto referrer descriptors.
 */
const ReferrerAnnotationsSchema = Schema.Record(Schema.String, Schema.String);

/**
 * Decodes an inline JSON annotations string into a string map.
 */
export const decodeInlineAnnotations = Schema.decodeUnknownOption(
  Schema.fromJsonString(ReferrerAnnotationsSchema),
);

/**
 * Decodes an unknown annotations object loaded from storage into a string map.
 */
export const decodeStoredAnnotations = Schema.decodeUnknownOption(ReferrerAnnotationsSchema);

/**
 * Schema for one referrer descriptor in the OCI image index response.
 */
const ReferrerDescriptorSchema = Schema.Struct({
  /**
   * Referrer manifest media type.
   */
  mediaType: Schema.String,

  /**
   * Referrer manifest digest.
   */
  digest: Schema.String,

  /**
   * Referrer manifest size in bytes.
   */
  size: Schema.Number,

  /**
   * Artifact type derived as the OCI distribution spec requires.
   */
  artifactType: Schema.optionalKey(Schema.String),

  /**
   * Annotations copied from the referrer manifest.
   */
  annotations: Schema.optionalKey(ReferrerAnnotationsSchema),
});

/**
 * Encodes the OCI referrers index JSON response body.
 */
export const encodeReferrersIndex = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      /**
       * OCI image index schema version, always 2.
       */
      schemaVersion: Schema.Number,

      /**
       * OCI image index media type.
       */
      mediaType: Schema.String,

      /**
       * Referrer descriptors on the current page.
       */
      manifests: Schema.Array(ReferrerDescriptorSchema),
    }),
  ),
);

/**
 * Matches a pagination `n` made only of decimal digits.
 */
const DIGITS_ONLY_PATTERN = /^\d+$/;

/**
 * Matches a `last` cursor: a creation time of up to 15 digits, then a digest of 1 to 256
 * characters.
 */
const REFERRER_CURSOR_PATTERN = /^(\d{1,15}):(.{1,256})$/;

/**
 * Largest descriptor payload one response carries, in bytes. Annotations can be hundreds of
 * kilobytes per referrer, so a page is cut at this budget (and continued with the `Link` header)
 * instead of at a row count alone. At least one referrer is always returned, so a client can always
 * make progress.
 */
const RESPONSE_BUDGET_BYTES = 2 * 1024 * 1024;

/**
 * Fixed JSON punctuation, field names and numeric cost besides stored strings.
 */
const DESCRIPTOR_OVERHEAD_BYTES = 512;

/**
 * Builds the `Link` value that continues a referrers page after its last selected row. The
 * continuation keeps the page size and the artifact type filter.
 */
export function referrersNextLink({
  repository,
  digest,
  artifactTypeFilter,
  limit,
  lastRow,
}: NextLinkInput): string {
  const params = new URLSearchParams({
    n: String(limit),
    last: `${lastRow.created_at}:${lastRow.digest}`,
  });
  if (artifactTypeFilter !== null) {
    params.set('artifactType', artifactTypeFilter);
  }

  return `</v2/${repository}/referrers/${digest}?${params.toString()}>; rel="next"`;
}

/**
 * Keeps a prefix within the byte budget, allowing one oversized legacy row for progress.
 */
export function withinResponseBudget(
  rows: ReadonlyArray<ReferrerCandidate>,
): Array<ReferrerCandidate> {
  const kept: Array<ReferrerCandidate> = [];
  let total = 0;
  for (const row of rows) {
    const bound = DESCRIPTOR_OVERHEAD_BYTES + row.response_bytes;
    if (kept.length > 0 && total + bound > RESPONSE_BUDGET_BYTES) {
      break;
    }

    total += bound;
    kept.push(row);
  }

  return kept;
}

/**
 * Parses `n`: absent is the page size cap, `0` is an empty page, anything but digits is invalid.
 */
export function parseLimit(value: string | null): number | 'invalid' | null {
  if (value === null) {
    return null;
  }

  if (!DIGITS_ONLY_PATTERN.test(value)) {
    return 'invalid';
  }

  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : 'invalid';
}

/**
 * Parses a `last` cursor of the form `<created_at>:<digest>`; null when malformed.
 */
export function parseCursor(value: string): ReferrerCursor | null {
  const match = REFERRER_CURSOR_PATTERN.exec(value);
  return match === null ? null : { createdAt: Number(match[1]), digest: match[2] ?? '' };
}

/**
 * Builds a referrer descriptor. `artifactType` comes from the manifest, falling back to the config
 * media type for image manifests and omitted for indexes (decided by the query); annotations are
 * copied.
 */
export function toReferrerDescriptor(
  row: ReferrerRow,
  annotations: ReferrerAnnotations | undefined,
): ReferrerDescriptor {
  const descriptor: ReferrerDescriptor = {
    mediaType: row.media_type,
    digest: row.digest,
    size: row.size,
  };
  if (row.artifact_type !== null) {
    descriptor.artifactType = row.artifact_type;
  }

  if (annotations !== undefined) {
    descriptor.annotations = annotations;
  }

  return descriptor;
}

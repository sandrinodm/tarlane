import { Predicate, Result, Schema } from 'effect';

/**
 * Maximum JSON nesting depth allowed in a manifest payload. Real OCI and Docker manifests stay far
 * below this; bounding depth before `JSON.parse` prevents deep recursion and nested-container heap
 * exhaustion.
 */
export const MAX_MANIFEST_JSON_DEPTH = 64;

/**
 * Maximum total JSON values and object keys allowed in a manifest payload. Bounding cardinality
 * before `JSON.parse` prevents multi-megabyte payloads of tiny arrays or objects from exhausting
 * the Worker isolate heap.
 */
export const MAX_MANIFEST_JSON_VALUES = 65_536;

/**
 * Top-level fields inspected on a parsed manifest object before media-type schema validation.
 */
export type ParsedManifestDocument = {
  /**
   * Manifest schema version, expected to be `2`.
   */
  readonly schemaVersion?: unknown;

  /**
   * Child manifest list on image indexes and manifest lists.
   */
  readonly manifests?: unknown;

  /**
   * Layer descriptor list on image manifests.
   */
  readonly layers?: unknown;

  /**
   * Blob reference list on artifact manifests.
   */
  readonly blobs?: unknown;

  /**
   * Artifact media type when declared at the top level.
   */
  readonly artifactType?: unknown;
};

/**
 * Rejection returned when a manifest byte buffer fails structural limits, JSON decoding, or root
 * object validation.
 */
export type ManifestJsonFailure = {
  /**
   * Machine-readable rejection reason matching {@link ManifestInvalidReason}.
   */
  readonly reason: 'invalid_json' | 'invalid_schema_version';

  /**
   * Client-visible rejection message.
   */
  readonly message: string;
};

/**
 * ASCII byte codes inspected while bounding JSON structure before decoding.
 */
const JSON_BYTE = {
  /**
   * Horizontal tab (`\t`).
   */
  tab: 0x09,

  /**
   * Line feed (`\n`).
   */
  lf: 0x0a,

  /**
   * Carriage return (`\r`).
   */
  cr: 0x0d,

  /**
   * Space (` `).
   */
  space: 0x20,

  /**
   * Double quote (`"`).
   */
  quote: 0x22,

  /**
   * Comma (`,`).
   */
  comma: 0x2c,

  /**
   * Colon (`:`).
   */
  colon: 0x3a,

  /**
   * Left bracket (`[`).
   */
  lbracket: 0x5b,

  /**
   * Backslash (`\`).
   */
  backslash: 0x5c,

  /**
   * Right bracket (`]`).
   */
  rbracket: 0x5d,

  /**
   * Left brace (`{`).
   */
  lbrace: 0x7b,

  /**
   * Right brace (`}`).
   */
  rbrace: 0x7d,
} as const;

/**
 * Decoder that parses UTF-8 JSON via `JSON.parse` without running a recursive WeakMap tree check.
 */
const decodeJsonUnknown = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown));

/**
 * Decodes the payload as strict UTF-8. Invalid bytes are refused instead of replaced, so the parsed
 * document always matches the bytes the digest covers. A byte order mark is kept, which makes the
 * JSON parser refuse it (RFC 8259 forbids sending one).
 */
function decodeUtf8(bytes: Uint8Array): Result.Result<string, ManifestJsonFailure> {
  return Result.try({
    try: () => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: () => ({ reason: 'invalid_json', message: 'manifest is not valid UTF-8' }),
  });
}

/**
 * Whether an ASCII byte is RFC 8259 JSON whitespace.
 */
function isJsonWhitespace(byte: number): boolean {
  return (
    byte === JSON_BYTE.space ||
    byte === JSON_BYTE.tab ||
    byte === JSON_BYTE.lf ||
    byte === JSON_BYTE.cr
  );
}

/**
 * Whether an ASCII byte terminates a JSON primitive literal (number, boolean, or null).
 */
function isJsonDelimiter(byte: number): boolean {
  return (
    isJsonWhitespace(byte) ||
    byte === JSON_BYTE.comma ||
    byte === JSON_BYTE.colon ||
    byte === JSON_BYTE.rbracket ||
    byte === JSON_BYTE.rbrace ||
    byte === JSON_BYTE.lbracket ||
    byte === JSON_BYTE.lbrace ||
    byte === JSON_BYTE.quote
  );
}

/**
 * Advances past a JSON string literal starting at the byte after its opening quote.
 */
function skipJsonString(bytes: Uint8Array, start: number): number {
  const length = bytes.byteLength;
  let index = start;
  while (index < length) {
    const inner = bytes[index] ?? 0;
    if (inner === JSON_BYTE.backslash) {
      index += 2;
      continue;
    }

    index += 1;
    if (inner === JSON_BYTE.quote) {
      return index;
    }
  }

  return index;
}

/**
 * Advances past a JSON primitive literal starting at its first byte.
 */
function skipJsonPrimitive(bytes: Uint8Array, start: number): number {
  const length = bytes.byteLength;
  let index = start + 1;
  while (index < length && !isJsonDelimiter(bytes[index] ?? 0)) {
    index += 1;
  }

  return index;
}

/**
 * Checks whether a UTF-8 JSON buffer stays within nesting depth and total value count limits
 * without allocating any heap objects.
 */
function checkJsonLimits(bytes: Uint8Array): ManifestJsonFailure | null {
  let depth = 0;
  let values = 0;
  const length = bytes.byteLength;
  let index = 0;
  while (index < length) {
    const byte = bytes[index] ?? 0;
    if (isJsonWhitespace(byte) || byte === JSON_BYTE.comma || byte === JSON_BYTE.colon) {
      index += 1;
      continue;
    }

    if (byte === JSON_BYTE.rbrace || byte === JSON_BYTE.rbracket) {
      depth -= 1;
      if (depth < 0) {
        return { reason: 'invalid_json', message: 'invalid JSON syntax' };
      }

      index += 1;
      continue;
    }

    values += 1;
    if (values > MAX_MANIFEST_JSON_VALUES) {
      return {
        reason: 'invalid_json',
        message: `manifest JSON exceeds maximum value count of ${MAX_MANIFEST_JSON_VALUES}`,
      };
    }

    if (byte === JSON_BYTE.lbrace || byte === JSON_BYTE.lbracket) {
      depth += 1;
      if (depth > MAX_MANIFEST_JSON_DEPTH) {
        return {
          reason: 'invalid_json',
          message: `manifest JSON exceeds maximum nesting depth of ${MAX_MANIFEST_JSON_DEPTH}`,
        };
      }

      index += 1;
      continue;
    }

    index =
      byte === JSON_BYTE.quote ? skipJsonString(bytes, index + 1) : skipJsonPrimitive(bytes, index);
  }

  return null;
}

/**
 * Bounds structural JSON depth and cardinality, parses the UTF-8 payload, and verifies that the
 * root value is an object with `schemaVersion === 2` without walking nested trees.
 */
export function decodeManifestJsonDocument(
  bytes: Uint8Array,
): Result.Result<ParsedManifestDocument, ManifestJsonFailure> {
  const limitFailure = checkJsonLimits(bytes);
  if (limitFailure !== null) {
    return Result.fail(limitFailure);
  }

  const text = decodeUtf8(bytes);
  if (Result.isFailure(text)) {
    return Result.fail(text.failure);
  }

  const decoded = decodeJsonUnknown(text.success);
  if (Result.isFailure(decoded)) {
    return Result.fail({ reason: 'invalid_json', message: decoded.failure.message });
  }

  const document = decoded.success;
  if (!Predicate.isObject(document) || document.schemaVersion !== 2) {
    return Result.fail({
      reason: 'invalid_schema_version',
      message: 'invalid manifest schema version',
    });
  }

  return Result.succeed(document);
}

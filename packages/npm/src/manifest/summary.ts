import { Option, Predicate, Schema } from 'effect';

/**
 * JSON-compatible value preserved from loosely typed package.json fields.
 */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | Array<JsonValue>
  | { [key: string]: JsonValue };

/**
 * Decoder for a JSON-encoded object record using Effect Schema.
 */
const decodeJsonValue = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/**
 * Version-scoped package manifest details shown by dashboard package views. The shape keeps npm
 * package.json fields separate from D1 and R2 concerns.
 */
export type ManifestSummary = {
  /**
   * Package author field copied from package.json. This field is preserved as JSON because npm
   * accepts multiple shapes.
   */
  author: JsonValue;

  /**
   * Package bugs field copied from package.json. This field is preserved as JSON because npm
   * accepts multiple shapes.
   */
  bugs: JsonValue;

  /**
   * Package funding field copied from package.json. This field is preserved as JSON because npm
   * accepts multiple shapes.
   */
  funding: JsonValue;

  /**
   * Package homepage URL when package.json provides a string. Malformed values are omitted from the
   * dashboard summary.
   */
  homepage: string | null;

  /**
   * Package repository field copied from package.json. This field is preserved as JSON because npm
   * accepts multiple shapes.
   */
  repository: JsonValue;

  /**
   * Maintainer identities attached to the package version. Callers provide this separately from the
   * manifest payload.
   */
  maintainers: Array<JsonValue>;

  /**
   * Package manager declaration when package.json provides a string. Malformed values are omitted
   * from the dashboard summary.
   */
  packageManager: string | null;

  /**
   * Module type declaration when package.json provides a string. Malformed values are omitted from
   * the dashboard summary.
   */
  type: string | null;

  /**
   * CommonJS entrypoint when package.json provides a string. Malformed values are omitted from the
   * dashboard summary.
   */
  main: string | null;

  /**
   * ESM entrypoint when package.json provides a string. Malformed values are omitted from the
   * dashboard summary.
   */
  module: string | null;

  /**
   * Type declaration entrypoint from types or typings. Malformed values are omitted from the
   * dashboard summary.
   */
  types: string | null;

  /**
   * Package exports field copied from package.json. This field is preserved as JSON because npm
   * accepts multiple shapes.
   */
  exports: JsonValue;

  /**
   * Package bin field copied from package.json. This field is preserved as JSON because npm accepts
   * multiple shapes.
   */
  bin: JsonValue;

  /**
   * Runtime engine constraints with only string values retained. Malformed engine entries are
   * omitted from the dashboard summary.
   */
  engines: Record<string, string>;

  /**
   * Supported operating systems with only string values retained. Malformed array entries are
   * omitted from the dashboard summary.
   */
  os: Array<string>;

  /**
   * Supported CPU architectures with only string values retained. Malformed array entries are
   * omitted from the dashboard summary.
   */
  cpu: Array<string>;
};

/**
 * Builds dashboard manifest details from a package.json-shaped object. The helper is pure so
 * publishing code can call it before storage writes.
 */
export function buildManifestSummary({
  manifest,
  maintainers,
}: {
  manifest: object;
  maintainers: ReadonlyArray<unknown>;
}): ManifestSummary {
  const fields = new Map<string, unknown>(Object.entries(manifest));
  return {
    author: jsonValue(fields.get('author')),
    bugs: jsonValue(fields.get('bugs')),
    funding: jsonValue(fields.get('funding')),
    homepage: stringValue(fields.get('homepage')),
    repository: jsonValue(fields.get('repository')),
    maintainers: maintainers.map(jsonValue),
    packageManager: stringValue(fields.get('packageManager')),
    type: stringValue(fields.get('type')),
    main: stringValue(fields.get('main')),
    module: stringValue(fields.get('module')),
    types: stringValue(fields.get('types')) ?? stringValue(fields.get('typings')),
    exports: jsonValue(fields.get('exports')),
    bin: jsonValue(fields.get('bin')),
    engines: stringRecord(fields.get('engines')),
    os: stringArray(fields.get('os')),
    cpu: stringArray(fields.get('cpu')),
  };
}

/**
 * Parses a stored manifest summary, or returns null when it is not a JSON object.
 *
 * Every field is re-validated so summaries written by older registry versions still produce the
 * current shape.
 */
export function parseManifestSummary(json: string | null | undefined): ManifestSummary | null {
  if (typeof json !== 'string') {
    return null;
  }

  const decoded = decodeJsonValue(json);
  if (Option.isNone(decoded) || !Predicate.isObject(decoded.value)) {
    return null;
  }

  const fields = new Map<string, unknown>(Object.entries(decoded.value));
  const rawMaintainers = fields.get('maintainers');
  return buildManifestSummary({
    manifest: decoded.value,
    maintainers: Array.isArray(rawMaintainers) ? rawMaintainers : [],
  });
}

/**
 * Whether a summary carries any package.json metadata at all.
 */
export function hasManifestSummaryData(summary: ManifestSummary): boolean {
  const nullableFields: ReadonlyArray<JsonValue> = [
    summary.author,
    summary.bugs,
    summary.funding,
    summary.homepage,
    summary.repository,
    summary.packageManager,
    summary.type,
    summary.main,
    summary.module,
    summary.types,
    summary.exports,
    summary.bin,
  ];
  return (
    nullableFields.some((value) => value !== null) ||
    summary.maintainers.length > 0 ||
    Object.keys(summary.engines).length > 0 ||
    summary.os.length > 0 ||
    summary.cpu.length > 0
  );
}

/**
 * Normalizes an unknown value into JSON, mapping unsupported values to null.
 */
export function jsonValue(value: unknown): JsonValue {
  if (isJsonScalar(value)) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(jsonValue);
  }

  if (!Predicate.isObject(value)) {
    return null;
  }

  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, jsonValue(entry)]));
}

/**
 * Whether a value is a JSON scalar (null, string, number or boolean) that can be kept unchanged.
 */
function isJsonScalar(value: unknown): value is null | string | number | boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  );
}

/**
 * Returns a string value when the manifest field has the expected scalar shape. Non-string values
 * are treated as absent.
 */
function stringValue(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * Returns only string entries from a manifest array field. Non-array values and malformed entries
 * are treated as absent.
 */
function stringArray(value: unknown): Array<string> {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.filter((entry): entry is string => typeof entry === 'string');
}

/**
 * Returns only string-valued entries from a manifest object field. Non-record values and malformed
 * entries are treated as absent.
 */
function stringRecord(value: unknown): Record<string, string> {
  if (!Predicate.isObject(value)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

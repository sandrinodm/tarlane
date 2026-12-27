import type { JsonObject, JsonValue } from '@tarlane/npm';

import { isValidSemverRange, jsonValue } from '@tarlane/npm';
import { Effect, Schema } from 'effect';

import type { RegistryError } from '../../runtime/errors.ts';
import type { JsonRecord } from '../../runtime/json.ts';
import type { PublishDocument, ValidatedPublish } from './types.ts';

import { isJsonRecord } from '../../runtime/json.ts';
import { invalid } from './failures.ts';
import { jsonStringOrNull, optionalStringField, truncateUtf8 } from './fields.ts';

/**
 * Encoder serializing JSON values without calling global `JSON.stringify` in Effect code.
 */
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * Reusable UTF-8 encoder for measuring metadata byte sizes.
 */
const utf8Encoder = new TextEncoder();

/**
 * Maximum dist-tags allowed in a single publish document.
 */
const MAX_DIST_TAGS_PER_PUBLISH = 16;

/**
 * Maximum dist-tag name length accepted across publish and management endpoints.
 */
const MAX_TAG_NAME_LENGTH = 64;

/**
 * Maximum UTF-8 byte lengths for persisted package metadata columns.
 */
const METADATA_BYTE_LIMITS = {
  /**
   * Maximum UTF-8 bytes for package descriptions.
   */
  description: 4 * 1024,

  /**
   * Maximum UTF-8 bytes for README filenames.
   */
  readmeFilename: 256,

  /**
   * Maximum UTF-8 bytes for homepage URLs.
   */
  homepage: 2 * 1024,

  /**
   * Maximum UTF-8 bytes for SPDX license fields.
   */
  license: 256,

  /**
   * Maximum UTF-8 bytes for serialized repository metadata JSON.
   */
  repositoryJson: 4 * 1024,

  /**
   * Maximum UTF-8 bytes for serialized keywords JSON.
   */
  keywordsJson: 8 * 1024,

  /**
   * Maximum UTF-8 bytes for serialized author metadata JSON.
   */
  authorJson: 4 * 1024,

  /**
   * Maximum UTF-8 bytes for serialized maintainers metadata JSON.
   */
  maintainersJson: 16 * 1024,
} as const;

/**
 * Mutable JSON object built by {@link sanitizeManifest}.
 */
export type SanitizedManifest = { [key: string]: JsonValue };

/**
 * Client-supplied `dist` fields kept on stored manifests. Everything else in `dist` is
 * registry-owned (tarball URL, digests, signatures, attestations) and is computed by the registry,
 * so a publisher cannot forge it.
 */
const CLIENT_DIST_FIELDS = new Set(['fileCount', 'unpackedSize']);

/**
 * Rejects a metadata field whose UTF-8 byte length exceeds `maxBytes`.
 */
function requireMetadataByteLimit(
  value: string | null,
  maxBytes: number,
  fieldLabel: string,
): Effect.Effect<void, RegistryError> {
  if (value !== null && utf8Encoder.encode(value).byteLength > maxBytes) {
    return Effect.fail(invalid(`${fieldLabel} exceeds maximum length`));
  }

  return Effect.void;
}

/**
 * Builds and validates the normalized package-level metadata columns from the publish document,
 * sanitized manifest, and tarball README fallback.
 */
export const buildPackageMetadata = Effect.fnUntraced(function* (
  document: PublishDocument,
  manifest: JsonObject,
  archiveReadme: { filename: string; content: string } | null,
  maxReadmeBytes: number,
): Effect.fn.Return<ValidatedPublish['packageMetadata'], RegistryError> {
  const readmeFromDocument = optionalStringField(document, 'readme');
  const readmeFromTarball = readmeFromDocument === null ? archiveReadme : null;
  const readme = truncateUtf8(
    readmeFromDocument ?? readmeFromTarball?.content ?? null,
    maxReadmeBytes,
  );
  const manifestDescription = optionalStringField(manifest, 'description');
  const description = optionalStringField(document, 'description') ?? manifestDescription;
  const readmeFilename =
    optionalStringField(document, 'readmeFilename') ?? readmeFromTarball?.filename ?? null;
  const homepage = optionalStringField(manifest, 'homepage');
  const repositoryJson = jsonStringOrNull(manifest.repository);
  const keywordsJson = encodeJson(Array.isArray(manifest.keywords) ? manifest.keywords : []);
  const license = optionalStringField(manifest, 'license');
  const authorJson = jsonStringOrNull(manifest.author);
  const maintainersJson =
    Array.isArray(document.maintainers) && document.maintainers.length > 0
      ? encodeJson(document.maintainers)
      : null;

  yield* requireMetadataByteLimit(
    description,
    METADATA_BYTE_LIMITS.description,
    'package description',
  );
  yield* requireMetadataByteLimit(
    manifestDescription,
    METADATA_BYTE_LIMITS.description,
    'package description',
  );
  yield* requireMetadataByteLimit(
    readmeFilename,
    METADATA_BYTE_LIMITS.readmeFilename,
    'readme filename',
  );
  yield* requireMetadataByteLimit(homepage, METADATA_BYTE_LIMITS.homepage, 'package homepage');
  yield* requireMetadataByteLimit(
    repositoryJson,
    METADATA_BYTE_LIMITS.repositoryJson,
    'package repository metadata',
  );
  yield* requireMetadataByteLimit(
    keywordsJson,
    METADATA_BYTE_LIMITS.keywordsJson,
    'package keywords',
  );
  yield* requireMetadataByteLimit(license, METADATA_BYTE_LIMITS.license, 'package license');
  yield* requireMetadataByteLimit(
    authorJson,
    METADATA_BYTE_LIMITS.authorJson,
    'package author metadata',
  );
  yield* requireMetadataByteLimit(
    maintainersJson,
    METADATA_BYTE_LIMITS.maintainersJson,
    'package maintainers metadata',
  );

  return {
    description,
    readme,
    readmeFilename,
    homepage,
    repositoryJson,
    keywordsJson,
    license,
    authorJson,
    maintainersJson,
  };
});

/**
 * Returns the dist-tags to store for a publish. A publish without dist-tags gets `latest` pointing
 * at the published version. Every tag must be a valid name and point at that version; anything else
 * fails the publish before metadata, R2 objects or token grants are persisted.
 */
export function validateDistTags(
  document: PublishDocument,
  version: string,
): Effect.Effect<Record<string, string>, RegistryError> {
  const rawDistTags = document['dist-tags'];
  if (rawDistTags === undefined) {
    return Effect.succeed({ latest: version });
  }

  if (!isJsonRecord(rawDistTags)) {
    return Effect.fail(invalid('dist-tags must be an object'));
  }

  const entries = Object.entries(rawDistTags);
  if (entries.length > MAX_DIST_TAGS_PER_PUBLISH) {
    return Effect.fail(invalid(`at most ${MAX_DIST_TAGS_PER_PUBLISH} dist-tags are allowed`));
  }

  const distTags: Record<string, string> = {};
  for (const [tag, targetVersion] of entries) {
    if (!isValidTagName(tag) || targetVersion !== version) {
      return Effect.fail(invalid('dist-tags must point at the published version'));
    }

    distTags[tag] = targetVersion;
  }

  return Effect.succeed(distTags);
}

/**
 * Tells whether a dist-tag name is usable. A name may not be empty, exceed 64 characters, start
 * with a dot, require URL encoding, or parse as a semver range, so it cannot be confused with a
 * version in an install spec.
 */
function isValidTagName(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_TAG_NAME_LENGTH &&
    !value.startsWith('.') &&
    encodeURIComponent(value) === value &&
    !isValidSemverRange(value)
  );
}

/**
 * Removes registry-owned fields from a publish manifest.
 *
 * `_id`, `_npmUser`, `hasInstallScript`, and registry `dist` fields are set by the registry; client
 * values are dropped so they cannot claim provenance, signatures, or hide install scripts.
 * `deprecated` is dropped too: `npm deprecate` sets it on the version, and could not clear one that
 * came with the manifest.
 */
export function sanitizeManifest(
  manifest: JsonRecord,
  packageName: string,
  version: string,
  hasInstallScript: boolean,
): SanitizedManifest {
  const entries: Array<[string, JsonValue]> = [];
  for (const [key, value] of Object.entries(manifest)) {
    if (
      key === '_attachments' ||
      key === '_npmUser' ||
      key === 'hasInstallScript' ||
      key === 'deprecated' ||
      key === 'dist'
    ) {
      continue;
    }

    entries.push([key, jsonValue(value)]);
  }

  entries.push(['_id', `${packageName}@${version}`]);
  if (hasInstallScript) {
    entries.push(['hasInstallScript', true]);
  }

  const dist = isJsonRecord(manifest.dist) ? manifest.dist : {};
  const sanitizedDist = Object.fromEntries(
    Object.entries(dist)
      .filter(
        ([key]) =>
          CLIENT_DIST_FIELDS.has(key) ||
          key === 'tarball' ||
          key === 'shasum' ||
          key === 'integrity',
      )
      .map(([key, value]): [string, JsonValue] => [key, jsonValue(value)]),
  );
  entries.push(['dist', sanitizedDist]);
  return Object.fromEntries(entries);
}

import type { JsonValue } from '@tarlane/npm';
import type { Schema } from 'effect';

import { jsonValue } from '@tarlane/npm';
import { ObjectStorage, StorageError } from '@tarlane/storage';
import { Cause, DateTime, Effect } from 'effect';

import type { JsonRecord } from '../../runtime/json.ts';
import type { PackageVisibility } from '../visibility.ts';

import { asJsonRecord, parseJsonRecord, parseJsonValue } from '../../runtime/json.ts';

/**
 * Milliseconds in one second, for turning a stored Unix timestamp into a `Date`.
 */
const MILLISECONDS_PER_SECOND = 1000;

/**
 * One or more trailing slashes at the end of a public URL.
 */
const TRAILING_SLASHES_PATTERN = /\/+$/;

/**
 * Client `dist` fields that are passed through; the rest of `dist` is registry-owned and rebuilt
 * from D1 on every read, so values a publisher smuggled into stored manifests never reach clients.
 */
const CLIENT_DIST_FIELDS = ['fileCount', 'unpackedSize'] as const;

/**
 * D1 row projection used by npm package metadata composition. Only columns needed by this module
 * are selected into this shape.
 */
export type PackageRow = {
  /**
   * Human-readable or npm-visible name carried by this registry shape. This field is part of npm
   * package metadata composition.
   */
  name: string;

  /**
   * Lowercase lookup key selected from D1 package rows. This field is part of npm package metadata
   * composition.
   */
  normalized_name: string;

  /**
   * Visibility selected in the same snapshot as the package content.
   */
  visibility: PackageVisibility;

  /**
   * Npm scope portion of a scoped package name, or null for unscoped packages. This field is part
   * of npm package metadata composition.
   */
  scope: string | null;

  /**
   * Human-readable description returned to npm-compatible clients. This field is part of npm
   * package metadata composition.
   */
  description: string | null;

  /**
   * README content returned in full package metadata when available. This field is part of npm
   * package metadata composition.
   */
  readme: string | null;

  /**
   * Original README filename selected from D1. This field is part of npm package metadata
   * composition.
   */
  readme_filename: string | null;

  /**
   * Active version currently assigned to the latest dist-tag. This field is part of npm package
   * metadata composition.
   */
  latest_version: string | null;

  /**
   * Package homepage copied from npm manifest metadata. This field is part of npm package metadata
   * composition.
   */
  homepage: string | null;

  /**
   * JSON-encoded repository manifest field selected from D1. This field is part of npm package
   * metadata composition.
   */
  repository_json: string | null;

  /**
   * JSON-encoded package keywords selected from D1. This field is part of npm package metadata
   * composition.
   */
  keywords_json: string;

  /**
   * Package license string copied from the manifest. This field is part of npm package metadata
   * composition.
   */
  license: string | null;

  /**
   * JSON-encoded author field selected from D1. This field is part of npm package metadata
   * composition.
   */
  author_json: string | null;

  /**
   * JSON-encoded maintainer list selected from D1. This field is part of npm package metadata
   * composition.
   */
  maintainers_json: string;

  /**
   * D1 metadata revision selected for ETag and conflict checks. This field is part of npm package
   * metadata composition.
   */
  metadata_rev: string;

  /**
   * Unix timestamp selected from D1 for creation time. This field is part of npm package metadata
   * composition.
   */
  created_at: number;

  /**
   * Unix timestamp selected from D1 for last update time. This field is part of npm package
   * metadata composition.
   */
  updated_at: number;
};

/**
 * D1 row projection used by npm package metadata composition. Only columns needed by this module
 * are selected into this shape.
 */
export type VersionRow = {
  /**
   * Semver package version associated with this registry row. This field is part of npm package
   * metadata composition.
   */
  version: string;

  /**
   * JSON-encoded manifest for the requested packument mode: the full or the abbreviated one.
   */
  manifest_json: string;

  /**
   * Unix timestamp selected from D1 for creation time. This field is part of npm package metadata
   * composition.
   */
  created_at: number;

  /**
   * Unix timestamp when a staged version became installable. This field is part of npm package
   * metadata composition.
   */
  activated_at: number | null;

  /**
   * R2 object key for the README extracted from this package version. This field is part of npm
   * package metadata composition.
   */
  readme_r2_key: string | null;

  /**
   * Original README filename extracted from this package version. This field is part of npm package
   * metadata composition.
   */
  readme_filename: string | null;

  /**
   * Stored content type for the README extracted from this package version. This field is part of
   * npm package metadata composition.
   */
  readme_content_type: string | null;

  /**
   * Base64 DER registry signature, when the version was signed.
   */
  registry_signature: string | null;

  /**
   * Key id of the registry signature.
   */
  registry_signature_key_id: string | null;
};

/**
 * D1 row projection used by npm package metadata composition. Only columns needed by this module
 * are selected into this shape.
 */
export type AttachmentRow = {
  /**
   * Semver package version associated with this registry row. This field is part of npm package
   * metadata composition.
   */
  version: string;

  /**
   * Attachment filename selected from D1. This field is part of npm package metadata composition.
   */
  attachment_name: string;

  /**
   * Stored MIME type for package attachment data. This field is part of npm package metadata
   * composition.
   */
  content_type: string;

  /**
   * R2 object key selected from the attachments table. This field is part of npm package metadata
   * composition.
   */
  r2_key: string;

  /**
   * Byte length of the package attachment. This field is part of npm package metadata composition.
   */
  length: number;

  /**
   * Legacy SHA-1 digest used by npm tarball metadata. This field is part of npm package metadata
   * composition.
   */
  sha1: string | null;

  /**
   * Stored SRI value selected from D1. This field is part of npm package metadata composition.
   */
  sha512_integrity: string | null;
};

/**
 * Registry-computed facts about each version that end up in `dist`.
 */
export type DistContext = {
  /**
   * Registry public URL used to build tarball and attestation URLs.
   */
  publicUrl: string;

  /**
   * Package name as stored.
   */
  packageName: string;

  /**
   * Tarball attachments by version.
   */
  attachments: Map<string, AttachmentRow>;
};

/**
 * JSON manifest object returned for a single package version.
 */
export type VersionManifestBody = { [key: string]: JsonValue };

/**
 * Composed abbreviated install-v1 packument body.
 */
export type AbbreviatedPackumentBody = {
  /**
   * Package name.
   */
  name: string;

  /**
   * ISO timestamp of the package's last update.
   */
  modified: string;

  /**
   * Dist-tag mapping filtered to visible versions.
   */
  'dist-tags': Record<string, string>;

  /**
   * Timestamp map containing `created`, `modified`, and each visible version.
   */
  time: Record<string, string>;

  /**
   * Map from version string to abbreviated version manifest.
   */
  versions: Record<string, VersionManifestBody>;
};

/**
 * Data shape used by npm package metadata composition. The type documents the boundary between
 * npm-compatible payloads and internal registry code.
 */
export type PackumentMode = 'full' | 'abbreviated';

/**
 * Composed version map and visible rows built during packument composition.
 */
type ComposedVersions = {
  /**
   * Map from version string to manifest JSON object with rebuilt `dist`.
   */
  versionMap: Record<string, VersionManifestBody>;

  /**
   * Version rows whose stored manifest parsed cleanly.
   */
  visibleVersions: Array<VersionRow>;
};

/**
 * Builds the registry-side facts that `dist` is built from.
 */
export function distContext(
  publicUrl: string,
  packageName: string,
  tarballs: Array<AttachmentRow>,
): DistContext {
  return {
    publicUrl,
    packageName,
    attachments: new Map(tarballs.map((row) => [row.version, row])),
  };
}

/**
 * Parses the HTTP `q` quality factor from media-type parameters, defaulting to 1.
 */
function parseMediaQuality(params: Array<string>): number {
  let quality = 1;
  for (const param of params) {
    const [name, value] = param.split('=');
    if (name?.trim().toLowerCase() === 'q') {
      const parsed = Number(value?.trim());
      quality = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 0), 1) : 1;
    }
  }

  return quality;
}

/**
 * Chooses the npm metadata representation requested by the client.
 *
 * Npm and pnpm request abbreviated metadata with `application/vnd.npm.install-v1+json`; browsers
 * and `npm view` generally use full JSON metadata. Quality values are honored: the abbreviated form
 * wins when its q is above zero and at least the best q offered for `application/json`,
 * `application/*`, or a catch-all range. On a tie it wins only when it is listed explicitly, so a
 * catch-all alone yields full metadata.
 */
export function resolvePackumentMode(acceptHeader: string | null): PackumentMode {
  if (acceptHeader === null) {
    return 'full';
  }

  let corgi: number | null = null;
  let full = 0;
  for (const part of acceptHeader.split(',')) {
    const [rawType = '', ...params] = part.split(';');
    const type = rawType.trim().toLowerCase();
    const quality = parseMediaQuality(params);
    if (type === 'application/vnd.npm.install-v1+json') {
      corgi = Math.max(corgi ?? 0, quality);
    } else if (type === 'application/json' || type === 'application/*' || type === '*/*') {
      full = Math.max(full, quality);
    }
  }

  return corgi !== null && corgi > 0 && corgi >= full ? 'abbreviated' : 'full';
}

/**
 * Composes Full Packument for npm package metadata composition. The helper combines D1 rows into
 * the npm registry document shape.
 */
export const composeFullPackument = Effect.fnUntraced(function* (
  context: DistContext,
  packageRow: PackageRow,
  versions: Array<VersionRow>,
  tagMap: Record<string, string>,
) {
  const composedVersions = composeVersions(context, versions);
  const visibleVersionSet = new Set(
    composedVersions.visibleVersions.map((version) => version.version),
  );
  const readme = yield* resolveFullPackumentReadme(packageRow, composedVersions.visibleVersions);
  return {
    _id: packageRow.name,
    _rev: packageRow.metadata_rev,
    name: packageRow.name,
    description: packageRow.description ?? undefined,
    'dist-tags': filterDistTags(tagMap, visibleVersionSet),
    versions: composedVersions.versionMap,
    time: composeTime(packageRow, composedVersions.visibleVersions),
    maintainers: parseStoredJson(packageRow.maintainers_json),
    author: parseStoredJson(packageRow.author_json),
    readme: readme.content ?? undefined,
    readmeFilename: readme.filename ?? undefined,
    homepage: packageRow.homepage ?? undefined,
    repository: parseStoredJson(packageRow.repository_json),
    keywords: parseStoredJson(packageRow.keywords_json),
    license: packageRow.license ?? undefined,
  };
});

/**
 * Composes Abbreviated Packument for npm package metadata composition. The helper combines D1 rows
 * into the npm registry document shape.
 */
export function composeAbbreviatedPackument(
  context: DistContext,
  packageRow: PackageRow,
  versions: Array<VersionRow>,
  tagMap: Record<string, string>,
): AbbreviatedPackumentBody {
  const composedVersions = composeVersions(context, versions);
  const visibleVersionSet = new Set(
    composedVersions.visibleVersions.map((version) => version.version),
  );
  return {
    name: packageRow.name,
    modified: toIso(packageRow.updated_at),
    'dist-tags': filterDistTags(tagMap, visibleVersionSet),
    time: composeTime(packageRow, composedVersions.visibleVersions),
    versions: composedVersions.versionMap,
  };
}

/**
 * Rebuilds a manifest's `dist` from registry data: tarball URL, digests, registry signatures.
 * Uploaded publisher provenance is retrieved explicitly; npm attestation verification also requires
 * a transparency-logged registry publish attestation, which this registry does not generate.
 */
export function withTarballDist(
  context: DistContext,
  version: string,
  manifest: JsonRecord,
  signature: Pick<VersionRow, 'registry_signature' | 'registry_signature_key_id'>,
): VersionManifestBody {
  const stored = asJsonRecord(manifest.dist);
  const distEntries: Array<[string, JsonValue]> = [];
  for (const field of CLIENT_DIST_FIELDS) {
    const value = stored[field];
    if (value !== undefined) {
      distEntries.push([field, jsonValue(value)]);
    }
  }

  const manifestEntries: Array<[string, JsonValue]> = [];
  for (const [key, value] of Object.entries(manifest)) {
    if (key !== 'dist') {
      manifestEntries.push([key, jsonValue(value)]);
    }
  }

  const attachment = context.attachments.get(version);
  if (attachment === undefined) {
    if (distEntries.length > 0) {
      manifestEntries.push(['dist', Object.fromEntries(distEntries)]);
    }

    return Object.fromEntries(manifestEntries);
  }

  distEntries.push([
    'tarball',
    composeTarballUrl(context.publicUrl, context.packageName, attachment.attachment_name),
  ]);
  if (attachment.sha1 !== null) {
    distEntries.push(['shasum', attachment.sha1]);
  }

  if (attachment.sha512_integrity !== null) {
    distEntries.push(['integrity', attachment.sha512_integrity]);
  }

  if (signature.registry_signature !== null && signature.registry_signature_key_id !== null) {
    distEntries.push([
      'signatures',
      [{ keyid: signature.registry_signature_key_id, sig: signature.registry_signature }],
    ]);
  }

  manifestEntries.push(['dist', Object.fromEntries(distEntries)]);
  return Object.fromEntries(manifestEntries);
}

/**
 * Resolves Readme for npm package metadata composition. Full packuments prefer the latest active
 * version README object and fall back to legacy package-level README fields when no version README
 * can be loaded.
 */
const resolveFullPackumentReadme = Effect.fnUntraced(function* (
  packageRow: PackageRow,
  versions: Array<VersionRow>,
) {
  const latestVersion = versions.find((version) => version.version === packageRow.latest_version);
  if (latestVersion?.readme_r2_key === null || latestVersion?.readme_r2_key === undefined) {
    return {
      content: packageRow.readme,
      filename: packageRow.readme_filename,
    };
  }

  const versionReadme = yield* readTextObject(latestVersion.readme_r2_key);
  if (versionReadme === null) {
    return {
      content: packageRow.readme,
      filename: packageRow.readme_filename,
    };
  }

  return {
    content: versionReadme,
    filename: latestVersion.readme_filename,
  };
});

/**
 * Composes Versions for npm package metadata composition. The helper combines D1 rows into the npm
 * registry document shape.
 */
function composeVersions(context: DistContext, versions: Array<VersionRow>): ComposedVersions {
  const entries: Array<[string, VersionManifestBody]> = [];
  const visibleVersions: Array<VersionRow> = [];
  for (const version of versions) {
    const manifest = parseJsonRecord(version.manifest_json);
    if (manifest === null) {
      continue;
    }

    entries.push([version.version, withTarballDist(context, version.version, manifest, version)]);
    visibleVersions.push(version);
  }

  return {
    versionMap: Object.fromEntries(entries),
    visibleVersions,
  };
}

/**
 * Keeps only dist-tags whose target version is visible in the composed packument.
 */
function filterDistTags(
  tagMap: Record<string, string>,
  visibleVersions: Set<string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(tagMap).filter(([, version]) => visibleVersions.has(version)),
  );
}

/**
 * Composes the packument `time` map from package and version timestamps.
 */
function composeTime(packageRow: PackageRow, versions: Array<VersionRow>): Record<string, string> {
  return Object.fromEntries([
    ['created', toIso(packageRow.created_at)],
    ['modified', toIso(packageRow.updated_at)],
    ...versions.map((version): [string, string] => [
      version.version,
      toIso(version.activated_at ?? version.created_at),
    ]),
  ]);
}

/**
 * Composes Tarball Url for npm package metadata composition. The helper combines D1 rows into the
 * npm registry document shape.
 */
function composeTarballUrl(publicUrl: string, packageName: string, attachmentName: string): string {
  const encodedName = encodeURIComponent(packageName);
  const encodedFile = encodeURIComponent(attachmentName);
  return `${trimTrailingSlashes(publicUrl)}/${encodedName}/-/${encodedFile}`;
}

/**
 * Removes the trailing slashes from a public URL so a path can be appended to it.
 */
function trimTrailingSlashes(publicUrl: string): string {
  return publicUrl.replace(TRAILING_SLASHES_PATTERN, '');
}

/**
 * Parses stored JSON metadata into a `Schema.Json` value, or undefined when null or malformed.
 */
function parseStoredJson(value: string | null): Schema.Json | undefined {
  return parseJsonValue(value);
}

/**
 * Reads text object content for npm package metadata composition. Missing R2 objects are treated as
 * absent metadata so legacy package README fields remain a compatible fallback.
 */
const readTextObject = Effect.fnUntraced(
  function* (key: string) {
    const storage = yield* ObjectStorage;
    const object = yield* storage.get(key);
    if (object === null) {
      return null;
    }

    return yield* Effect.tryPromise({
      try: () => object.text(),
      catch: (cause) => new StorageError({ operation: 'getText', key, cause }),
    });
  },
  (effect, key) =>
    effect.pipe(
      Effect.tapError((error) =>
        Effect.logWarning('package metadata object could not be read', Cause.fail(error)).pipe(
          Effect.annotateLogs({ event: 'npm.package.metadata_object_read_failed', key }),
        ),
      ),
      Effect.orElseSucceed(() => null),
    ),
);

/**
 * Converts a stored Unix timestamp in seconds to an ISO-8601 string.
 */
function toIso(seconds: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(seconds * MILLISECONDS_PER_SECOND));
}

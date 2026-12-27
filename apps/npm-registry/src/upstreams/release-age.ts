import type { Schema } from 'effect';

import type { JsonRecord } from '../runtime/json.ts';

import { asJsonRecord, isJsonRecord } from '../runtime/json.ts';

/**
 * Milliseconds in one second, to convert the policy's minimum age.
 */
const MILLIS_PER_SECOND = 1000;

/**
 * Release age filtering policy for upstream package metadata.
 *
 * A policy that filters (`minReleaseAgeSeconds` above zero) carries the current time, which callers
 * read from the Effect clock; a policy of zero leaves metadata untouched and needs no time.
 */
export type ReleaseAgePolicy =
  | {
      /**
       * Minimum age in seconds required before an upstream version is eligible.
       */
      minReleaseAgeSeconds: number;

      /**
       * Current time in milliseconds the release ages are measured against.
       */
      nowMs: number;
    }
  | {
      /**
       * No minimum age: the metadata is returned as it is.
       */
      minReleaseAgeSeconds: 0;

      /**
       * Current time in milliseconds; not needed when nothing is filtered.
       */
      nowMs?: number;
    };

/**
 * Packument shape after release age filtering has normalized mutable fields.
 */
type FilteredPackument<T extends JsonRecord> = Omit<T, 'versions' | 'dist-tags' | 'time'> & {
  /**
   * Version manifests that passed the release age policy.
   */
  versions: JsonRecord;

  /**
   * Dist-tags whose target versions passed the release age policy.
   */
  'dist-tags': Record<string, string>;

  /**
   * Package time metadata plus release timestamps for allowed versions.
   */
  time: JsonRecord;
};

/**
 * Packument returned by release age filtering, either unchanged or normalized.
 */
export type ReleaseAgePackument<T extends JsonRecord> = T | FilteredPackument<T>;

/**
 * Concrete version and manifest resolved from an upstream packument.
 */
export type ResolvedPackumentManifest = {
  /**
   * Concrete semver version that matched the requested version or dist-tag.
   */
  version: string;

  /**
   * Version manifest JSON object.
   */
  manifest: JsonRecord;
};

/**
 * Filters an upstream packument to versions old enough for the release age policy.
 */
export function filterPackumentByReleaseAge<T extends JsonRecord>(
  body: T,
  policy: ReleaseAgePolicy,
): ReleaseAgePackument<T> {
  const nowMs = policy.nowMs;
  if (policy.minReleaseAgeSeconds <= 0 || nowMs === undefined) {
    return body;
  }

  const oldestAllowedMs = nowMs - policy.minReleaseAgeSeconds * MILLIS_PER_SECOND;
  const versions = asJsonRecord(body.versions);
  const time = asJsonRecord(body.time);
  const allowedVersions = Object.entries(versions).filter(([version]) => {
    const releaseTime = releaseTimeForVersion(time, version);
    return releaseTime !== null && releaseTime <= oldestAllowedMs;
  });
  const allowedVersionNames = new Set(allowedVersions.map(([version]) => version));
  const distTags = asJsonRecord(body['dist-tags']);
  const filteredDistTagEntries = Object.entries(distTags).filter(
    (entry): entry is [string, string] =>
      typeof entry[1] === 'string' && allowedVersionNames.has(entry[1]),
  );
  const filteredDistTags = Object.fromEntries(filteredDistTagEntries);
  const latestWasRemoved =
    typeof distTags.latest === 'string' && !allowedVersionNames.has(distTags.latest);
  const newestVersion = newestAllowedVersion(
    allowedVersions.map(([version]) => version),
    time,
  );
  if (latestWasRemoved && newestVersion !== null) {
    filteredDistTags.latest = newestVersion;
  }

  return {
    ...body,
    versions: Object.fromEntries(allowedVersions),
    'dist-tags': filteredDistTags,
    time: filteredTime(time, allowedVersionNames),
  };
}

/**
 * Resolves a manifest from an upstream packument by dist-tag or concrete version.
 */
export function resolveManifestFromPackument(
  body: JsonRecord,
  versionOrTag: string,
): ResolvedPackumentManifest | null {
  const versions = asJsonRecord(body.versions);
  const distTags = asJsonRecord(body['dist-tags']);
  // Own properties only: the name comes from the request and could be `__proto__`.
  const taggedVersion = Object.hasOwn(distTags, versionOrTag) ? distTags[versionOrTag] : undefined;
  if (typeof taggedVersion === 'string') {
    return resolvedManifest(versions, taggedVersion);
  }

  return resolvedManifest(versions, versionOrTag);
}

/**
 * The manifest of a version the packument lists itself, or null.
 */
function resolvedManifest(versions: JsonRecord, version: string): ResolvedPackumentManifest | null {
  const manifest = Object.hasOwn(versions, version) ? versions[version] : undefined;
  return isJsonRecord(manifest) ? { version, manifest } : null;
}

/**
 * Checks whether a concrete version tarball is present in a filtered packument.
 */
export function isTarballAllowedByPackument(
  body: JsonRecord,
  version: string,
  tarballName: string,
): boolean {
  const resolved = resolveManifestFromPackument(body, version);
  if (resolved === null || resolved.version !== version) {
    return false;
  }

  const dist = asJsonRecord(resolved.manifest.dist);
  const tarball = typeof dist.tarball === 'string' ? dist.tarball : null;
  if (tarball === null) {
    return false;
  }

  return remoteTarballName(tarball) === tarballName;
}

/**
 * Builds a filtered npm time object with metadata and allowed version timestamps.
 */
function filteredTime(time: JsonRecord, allowedVersionNames: Set<string>): JsonRecord {
  const filtered: Record<string, Schema.Json> = {};

  for (const key of ['created', 'modified']) {
    const value = time[key];
    if (Object.hasOwn(time, key) && value !== undefined) {
      filtered[key] = value;
    }
  }

  for (const version of allowedVersionNames) {
    const value = time[version];
    if (value !== undefined) {
      filtered[version] = value;
    }
  }

  return filtered;
}

/**
 * Reads a parseable release timestamp for a version from an npm time object.
 */
function releaseTimeForVersion(time: JsonRecord, version: string): number | null {
  const value = time[version];
  if (typeof value !== 'string') {
    return null;
  }

  const releaseTime = Date.parse(value);
  return Number.isNaN(releaseTime) ? null : releaseTime;
}

/**
 * Finds the newest allowed version using release timestamps from an npm time object.
 */
function newestAllowedVersion(versions: Array<string>, time: JsonRecord): string | null {
  let newestVersion: string | null = null;
  let newestTime = Number.NEGATIVE_INFINITY;

  for (const version of versions) {
    const releaseTime = releaseTimeForVersion(time, version);
    if (releaseTime !== null && releaseTime > newestTime) {
      newestVersion = version;
      newestTime = releaseTime;
    }
  }

  return newestVersion;
}

/**
 * Extracts and decodes the filename from a remote tarball URL.
 */
function remoteTarballName(value: string): string | null {
  try {
    const path = new URL(value).pathname;
    const filename = path.slice(path.lastIndexOf('/') + 1);
    return decodeURIComponent(filename);
  } catch {
    return null;
  }
}

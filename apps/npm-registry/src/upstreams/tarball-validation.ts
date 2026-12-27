import { isValidSemverVersion } from '@tarlane/npm';
import { Effect } from 'effect';

import type { TarballDigests } from './cache.ts';
import type { UpstreamRegistry } from './config.ts';

import { asJsonRecord } from '../runtime/json.ts';
import { nowMillis } from '../runtime/time.ts';
import {
  forgetUpstreamMetadata,
  recallUpstreamMetadata,
  upstreamCacheIdentity,
  upstreamMetadataCacheRequest,
  upstreamMetadataVariant,
} from './cache.ts';
import {
  fetchUpstreamText,
  parseJsonObject,
  UPSTREAM_METADATA_MAX_BYTES,
  UPSTREAM_VERSION_MANIFEST_MAX_BYTES,
} from './http.ts';
import { filterPackumentByReleaseAge, isTarballAllowedByPackument } from './release-age.ts';

/**
 * Extension of an npm tarball filename.
 */
const TARBALL_EXTENSION = '.tgz';

/**
 * Maximum length accepted for `dist.integrity` before splitting on whitespace.
 */
const MAX_INTEGRITY_LENGTH = 4 * 1024;

/**
 * Matches the whitespace that separates the entries of an SRI integrity string.
 */
const WHITESPACE_RUN_PATTERN = /\s+/;

/**
 * Outcome of release-age validation before upstream tarball byte streaming.
 *
 * `not_found` means the package does not exist on this upstream (HTTP 404), so lower-priority
 * upstreams may be tried. `blocked` means this upstream returned a 200 packument for the package
 * whose release-age policy rejected the version/tarball, so lower-priority upstreams must NOT be
 * tried.
 */
type TarballValidationResult =
  | { ok: true }
  | { ok: false; kind: 'not_found' }
  | { ok: false; kind: 'blocked' }
  | { ok: false; kind: 'upstream_failed' };

/**
 * What the release-age checks of one tarball request need: the tarball, the version it names, and
 * the policy it is checked under.
 */
export type TarballCheck = {
  /**
   * Package the tarball belongs to.
   */
  readonly packageName: string;

  /**
   * Tarball filename as the client requested it.
   */
  readonly tarballName: string;

  /**
   * Version the tarball names, or null when the request does not reveal one.
   */
  readonly versionHint: string | null;

  /**
   * Minimum release age in seconds; zero disables the check.
   */
  readonly minReleaseAgeSeconds: number;

  /**
   * Incoming client request whose safe headers are forwarded upstream.
   */
  readonly request: Request;

  /**
   * Whether a response may be stored in shared HTTP caches.
   */
  readonly shared: boolean;
};

/**
 * Builds the upstream request headers that are safe to forward.
 */
export function upstreamTarballRequestHeaders(
  request: Request,
  options: {
    accept?: string;
    forwardTarballHeaders?: boolean;
    ifNoneMatch?: string | null;
  } = {},
): Headers {
  const headers = new Headers();
  const forwardTarballHeaders = options.forwardTarballHeaders ?? true;
  const accept = options.accept ?? request.headers.get('Accept');
  const ifNoneMatch = options.ifNoneMatch ?? null;
  const range = request.headers.get('Range');
  const userAgent = request.headers.get('User-Agent');
  if (accept !== null) {
    headers.set('Accept', accept);
  }

  if (forwardTarballHeaders && ifNoneMatch !== null) {
    headers.set('If-None-Match', ifNoneMatch);
  }

  if (forwardTarballHeaders && range !== null) {
    headers.set('Range', range);
  }

  if (userAgent !== null) {
    headers.set('User-Agent', userAgent);
  }

  return headers;
}

/**
 * Checks an upstream packument policy before allowing direct tarball streaming.
 */
export const validateUpstreamTarball = Effect.fnUntraced(function* (
  upstream: UpstreamRegistry,
  check: TarballCheck,
  versionHint: string | null,
) {
  if (versionHint === null) {
    return { ok: false, kind: 'blocked' } satisfies TarballValidationResult;
  }

  const encodedName = encodeURIComponent(check.packageName);
  const { response, text } = yield* fetchUpstreamText(
    upstream,
    encodedName,
    upstreamTarballRequestHeaders(check.request, {
      accept: 'application/json',
      forwardTarballHeaders: false,
    }),
    {},
    UPSTREAM_METADATA_MAX_BYTES,
  );
  if (response.status === 404) {
    const identity = yield* upstreamCacheIdentity(upstream);
    if (identity !== null) {
      for (const variant of [
        upstreamMetadataVariant('full', check.minReleaseAgeSeconds),
        upstreamMetadataVariant('install', check.minReleaseAgeSeconds),
      ]) {
        yield* forgetUpstreamMetadata(upstreamMetadataCacheRequest(identity, variant, encodedName));
      }
    }

    return { ok: false, kind: 'not_found' } satisfies TarballValidationResult;
  }

  const packument = response.ok ? parseJsonObject(text) : null;
  if (packument === null) {
    // The upstream is unreachable or answered garbage: decide from the last
    // remembered release-age-filtered packument, so tarballs that were allowed
    // stay available (including from the cache) during upstream outages.
    return (yield* staleTarballAllowed(upstream, check, versionHint))
      ? ({ ok: true } satisfies TarballValidationResult)
      : ({ ok: false, kind: 'upstream_failed' } satisfies TarballValidationResult);
  }

  const filtered = filterPackumentByReleaseAge(packument, {
    minReleaseAgeSeconds: check.minReleaseAgeSeconds,
    nowMs: yield* nowMillis,
  });
  return isTarballAllowedByPackument(filtered, versionHint, check.tarballName)
    ? ({ ok: true } satisfies TarballValidationResult)
    : ({ ok: false, kind: 'blocked' } satisfies TarballValidationResult);
});

/**
 * Checks a tarball against the remembered, already release-age-filtered packument of an upstream
 * whose live packument cannot be fetched.
 *
 * The remembered documents only contain versions that were old enough when they were stored, so a
 * version they list stays allowed and any other version stays unavailable.
 */
const staleTarballAllowed = Effect.fnUntraced(function* (
  upstream: UpstreamRegistry,
  check: TarballCheck,
  versionHint: string,
) {
  // Remembered documents are keyed by the policy they were filtered under, so
  // one made under a looser policy than today's is never found.
  const identity = yield* upstreamCacheIdentity(upstream);
  if (identity === null) {
    return false;
  }

  for (const variant of [
    upstreamMetadataVariant('full', check.minReleaseAgeSeconds),
    upstreamMetadataVariant('install', check.minReleaseAgeSeconds),
  ]) {
    const cached = yield* recallUpstreamMetadata(
      upstreamMetadataCacheRequest(identity, variant, encodeURIComponent(check.packageName)),
    );
    const packument = parseJsonObject(cached);
    if (
      packument !== null &&
      isTarballAllowedByPackument(packument, versionHint, check.tarballName)
    ) {
      yield* Effect.logWarning('release-age check used stale upstream metadata').pipe(
        Effect.annotateLogs({
          event: 'npm.passthrough.tarball.stale_validation',
          upstreamId: upstream.id,
          packageName: check.packageName,
        }),
      );
      return true;
    }
  }

  return false;
});

/**
 * Checks streamed tarball digests against the upstream version manifest.
 *
 * `dist.integrity` is preferred; versions published before npm recorded it fall back to
 * `dist.shasum`. Unknown versions, unreachable upstreams, and manifests without digests all count
 * as unverified, so nothing is cached on trust alone.
 */
export const matchesUpstreamDigests = Effect.fnUntraced(function* (
  upstream: UpstreamRegistry,
  packageName: string,
  version: string | null,
  digests: TarballDigests,
) {
  if (version === null || version.length === 0 || version === '.' || version === '..') {
    return false;
  }

  const { text } = yield* fetchUpstreamText(
    upstream,
    `${encodeURIComponent(packageName)}/${encodeURIComponent(version)}`,
    new Headers({ Accept: 'application/json' }),
    {},
    UPSTREAM_VERSION_MANIFEST_MAX_BYTES,
  );
  const manifest = parseJsonObject(text);
  const dist = manifest?.dist;
  if (dist === null || typeof dist !== 'object') {
    return false;
  }

  const { integrity, shasum } = asJsonRecord(dist);
  if (typeof integrity === 'string') {
    if (integrity.length > MAX_INTEGRITY_LENGTH) {
      return false;
    }

    const sha512Entries = integrity
      .trim()
      .split(WHITESPACE_RUN_PATTERN)
      .filter((entry) => entry.startsWith('sha512-'));
    if (sha512Entries.length > 0) {
      return sha512Entries.includes(digests.integrity);
    }
  }

  return typeof shasum === 'string' && shasum.toLowerCase() === digests.shasum;
});

/**
 * Derives the version from an npm-style `<name>-<version>.tgz` filename.
 *
 * Lockfiles store tarball URLs without this registry's `npm_version` hint, so release-age checks
 * fall back to the conventional filename.
 */
export function versionFromTarballName(packageName: string, tarballName: string): string | null {
  const unscopedName = packageName.split('/').at(-1) ?? packageName;
  const prefix = `${unscopedName}-`;
  if (
    !tarballName.toLowerCase().startsWith(prefix.toLowerCase()) ||
    !tarballName.endsWith(TARBALL_EXTENSION)
  ) {
    return null;
  }

  const version = tarballName.slice(prefix.length, -TARBALL_EXTENSION.length);
  return isValidSemverVersion(version) ? version : null;
}

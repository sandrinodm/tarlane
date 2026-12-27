import { decodePackageSegment, parsePackageName } from '@tarlane/npm';
import { ObjectStorage } from '@tarlane/storage';
import { IncomingRequest } from '@tarlane/workers';
import { Effect, Option, Schema } from 'effect';

import type { DownloadEvent } from '../../downloads/events.ts';

import { authorizePackageRead } from '../../auth/package-read.ts';
import { canReadPackage, requireToken } from '../../auth/tokens.ts';
import { DownloadEvents } from '../../downloads/events.ts';
import {
  noStoreCacheHeaders,
  notModified,
  packumentCacheHeaders,
  tarballCacheHeaders,
  versionManifestCacheHeaders,
} from '../../http/cache.ts';
import { jsonResponse } from '../../http/responses.ts';
import { listDistTags } from '../../packages/management/index.ts';
import {
  getPackageMetadata,
  getPackageRevision,
  getTarballMetadata,
  getVersionMetadata,
  resolvePackumentMode,
} from '../../packages/metadata/index.ts';
import { getPackageVisibility } from '../../packages/visibility.ts';
import { RegistryConfig } from '../../runtime/config.ts';
import { RegistryError } from '../../runtime/errors.ts';
import { isLocallyOwnedScope } from '../../upstreams/config.ts';
import {
  fetchUpstreamPackageMetadata,
  fetchUpstreamVersionMetadata,
} from '../../upstreams/metadata.ts';
import { fetchUpstreamTarball } from '../../upstreams/tarballs.ts';

/**
 * Message for a package the caller cannot see, or one that does not exist.
 */
const PACKAGE_NOT_FOUND = 'package not found';

/**
 * Message for a version that is not in the packument.
 */
const VERSION_NOT_FOUND = 'version not found';

/**
 * Message for a tarball that is not listed for the version.
 */
const TARBALL_NOT_FOUND = 'tarball not found';

/**
 * Matches the scope segment of npm's scoped attachment path, `@scope` or `%40scope`.
 */
const SCOPED_ATTACHMENT_SCOPE_PATTERN = /^(?:@|%40)/i;

/**
 * Matches the weak validator prefix of an entity tag.
 */
const WEAK_ENTITY_TAG_PREFIX = /^W\//i;

/**
 * Packument representation: the full document or the abbreviated install document.
 */
type PackumentMode = 'full' | 'abbreviated';

/**
 * A package read after `authorizePackageRead` has checked the caller.
 */
type PackageRead = Effect.Success<ReturnType<typeof authorizePackageRead>>;

/**
 * Tarball metadata for a version that D1 lists, as `getTarballMetadata` returns it.
 */
type LocalTarball = NonNullable<Effect.Success<ReturnType<typeof getTarballMetadata>>>;

/**
 * Handles Package Metadata for npm package route handlers. It composes packuments from D1 after
 * package-level read authorization.
 */
const handlePackageMetadata = Effect.fn('handlePackageMetadata')(function* (
  escapedPackageName: string,
) {
  const request = yield* IncomingRequest;
  const auth = yield* authorizePackageRead(escapedPackageName);
  const mode = resolvePackumentMode(request.headers.get('Accept'));
  const conditional = request.headers.get('If-None-Match');
  const revision =
    conditional === null ? null : yield* getPackageRevision(auth.packageName.normalizedName);
  if (revision !== null) {
    const entityTag = packumentEntityTag(revision.metadataRev, mode);
    if (requestMatchesEntityTag(conditional, entityTag)) {
      yield* authorizePackageRead(auth.packageName, revision.visibility);
      return notModified(
        packumentCacheHeaders(`"${entityTag}"`, { 'Content-Type': packumentContentType(mode) }),
      );
    }
  }

  const metadata = yield* getPackageMetadata(auth.packageName.normalizedName, mode);
  if (metadata === null) {
    return yield* missingPackageMetadata(auth, request, mode);
  }

  yield* authorizePackageRead(auth.packageName, metadata.visibility);

  // Fully unpublished packages and names reserved by a staged first version
  // keep their row so the name stays claimed, but npm should see no package.
  if (!metadata.hasActiveVersions) {
    return yield* RegistryError.notFound('package has no published versions');
  }

  // Full and abbreviated packuments are different representations, so each
  // gets its own strong validator.
  const entityTag = packumentEntityTag(metadata.metadataRev, mode);
  const headers = packumentCacheHeaders(`"${entityTag}"`, {
    'Content-Type': metadata.contentType,
  });
  return jsonResponse(metadata.body, { headers });
});

/**
 * Builds a 404 whose reason is normalized to `'not found'` in `hide` mode so missing resources
 * cannot be distinguished from unauthorized private packages.
 */
const packageNotFound = Effect.fnUntraced(function* (revealReason: string) {
  const { privateNotFoundMode } = yield* RegistryConfig;
  return yield* RegistryError.notFound(
    privateNotFoundMode === 'reveal' ? revealReason : 'not found',
  );
});

/**
 * Answers a packument request for a package with no local metadata: from the upstream registry when
 * the scope is not locally owned, otherwise a 404. The 404 wording follows `privateNotFoundMode`.
 */
const missingPackageMetadata = Effect.fnUntraced(function* (
  auth: PackageRead,
  request: Request,
  mode: PackumentMode,
) {
  const upstream = (yield* canReadUpstreamPackage(auth))
    ? yield* fetchUpstreamPackageMetadata(auth.packageName.requestedName, mode, request)
    : null;
  if (upstream !== null) {
    return upstream.response;
  }

  return yield* packageNotFound(PACKAGE_NOT_FOUND);
});

/**
 * Handles Package Version for npm package route handlers. Version manifests are used by npm view
 * and clients that resolve tags directly.
 */
const handlePackageVersion = Effect.fn('handlePackageVersion')(function* (
  escapedPackageName: string,
  versionOrTagSegment: string,
) {
  const request = yield* IncomingRequest;
  const auth = yield* authorizePackageRead(escapedPackageName);
  const versionOrTag = decodePackageSegment(versionOrTagSegment);
  if (versionOrTag === null || versionOrTag.length === 0) {
    return yield* packageNotFound(VERSION_NOT_FOUND);
  }

  const version = yield* getVersionMetadata(auth.packageName.normalizedName, versionOrTag);
  if (version === null) {
    const upstream = (yield* canReadUpstreamPackage(auth))
      ? yield* fetchUpstreamVersionMetadata(auth.packageName.requestedName, versionOrTag, request)
      : null;
    if (upstream !== null) {
      return upstream.response;
    }

    return yield* packageNotFound(VERSION_NOT_FOUND);
  }

  yield* authorizePackageRead(auth.packageName, version.visibility);
  return jsonResponse(version.body, { headers: versionManifestCacheHeaders() });
});

/**
 * Handles Package Tarball for npm package route handlers. D1 metadata is checked before R2 so
 * inactive or missing attachments are never streamed.
 */
const handlePackageTarball = Effect.fn('handlePackageTarball')(function* (
  escapedPackageName: string,
  tarballNameSegment: string,
) {
  const request = yield* IncomingRequest;
  const auth = yield* authorizePackageRead(escapedPackageName);
  const decodedTarballName = decodePackageSegment(tarballNameSegment);
  if (decodedTarballName === null || decodedTarballName.length === 0) {
    return yield* packageNotFound(TARBALL_NOT_FOUND);
  }

  const tarballName = unscopedTarballName(decodedTarballName, auth.packageName.scope);
  const tarball = yield* getTarballMetadata(auth.packageName.normalizedName, tarballName);
  if (tarball === null) {
    return yield* upstreamTarball(auth, request, tarballName);
  }

  const selected = yield* authorizePackageRead(auth.packageName, tarball.visibility);
  return yield* localTarball(selected, request, tarball);
});

/**
 * Streams a tarball that D1 lists as active, from R2. The download is counted only when the body is
 * sent, not for a HEAD request or when the caller's ETag answers 304.
 */
const localTarball = Effect.fnUntraced(function* (
  auth: PackageRead,
  request: Request,
  tarball: LocalTarball,
) {
  const storage = yield* ObjectStorage;
  const stored = request.method === 'HEAD' ? null : yield* storage.get(tarball.r2Key);
  const object = request.method === 'HEAD' ? yield* storage.head(tarball.r2Key) : stored;
  if (object === null) {
    return yield* RegistryError.create(
      500,
      'storage_error',
      'tarball object missing',
      'E_STORAGE_FAILED',
    );
  }

  const body = stored?.body ?? null;
  const { requireAuth } = yield* RegistryConfig;
  const headers = tarballCacheHeaders({
    contentType: tarball.contentType,
    etag: object.httpEtag,
    size: tarball.length,
    shared: tarball.visibility === 'public' && !requireAuth,
  });
  if (requestMatchesEntityTag(request.headers.get('If-None-Match'), object.etag)) {
    // Release the R2 stream when the response has no body.
    if (body !== null) {
      yield* Effect.tryPromise({
        try: () => body.cancel(),
        catch: () => 'cancel_failed' as const,
      }).pipe(Effect.ignore);
    }

    return notModified(headers);
  }

  if (body !== null) {
    yield* recordDownload({
      packageName: auth.packageName.name,
      reference: tarball.version,
      source: 'local',
      tokenId: auth.token?.id ?? null,
      bytes: tarball.length,
    });
  }

  return new Response(body, {
    status: 200,
    headers,
  });
});

/**
 * Answers a tarball that D1 does not list from the upstream registry. Local packages never fall
 * back to the upstream, which could serve someone else's package under the same name.
 */
const upstreamTarball = Effect.fnUntraced(function* (
  auth: PackageRead,
  request: Request,
  tarballName: string,
) {
  const upstream = (yield* canReadUpstreamPackage(auth))
    ? yield* fetchUpstreamTarball(auth.packageName.requestedName, tarballName, request)
    : null;
  if (upstream === null) {
    return yield* packageNotFound(TARBALL_NOT_FOUND);
  }

  if (upstream.response.status === 200 && request.method !== 'HEAD') {
    yield* recordDownload({
      packageName: auth.packageName.name,
      reference: tarballName,
      source: 'upstream',
      tokenId: null,
      bytes: Number(upstream.response.headers.get('Content-Length') ?? 0),
    });
  }

  return upstream.response;
});

/**
 * Local names and owned scopes shadow upstream names. An initially missing package can be published
 * before the content lookup finishes.
 */
const canReadUpstreamPackage = Effect.fnUntraced(function* (auth: PackageRead) {
  if (auth.visibility !== null) {
    return false;
  }

  const selected = yield* authorizePackageRead(auth.packageName);
  return selected.visibility === null && !(yield* isLocallyOwnedScope(auth.packageName.scope));
});

/**
 * Handles Package Visibility for npm package route handlers. Every failure uses the
 * OpenAPI-documented 401 denial so lookups never reveal whether a private package exists.
 */
const handlePackageVisibility = Effect.fn('handlePackageVisibility')(function* (
  escapedPackageName: string,
) {
  const token = yield* requireToken;
  const packageName = parsePackageName(escapedPackageName);
  if (packageName === null) {
    return yield* RegistryError.unauthorized();
  }

  const visibility = yield* getPackageVisibility(packageName.normalizedName);
  if (visibility === null) {
    return yield* RegistryError.unauthorized();
  }

  if (
    visibility === 'private' &&
    !(yield* canReadPackage(token, packageName.name, packageName.scope))
  ) {
    return yield* RegistryError.unauthorized();
  }

  return jsonResponse({ [packageName.name]: visibility, public: visibility === 'public' });
});

/**
 * Handles `npm dist-tag ls`.
 */
const handleListDistTags = Effect.fn('handleListDistTags')(function* (escapedPackageName: string) {
  const auth = yield* authorizePackageRead(escapedPackageName);
  const local = yield* listDistTags(auth.packageName.normalizedName);
  if (local !== null) {
    yield* authorizePackageRead(auth.packageName, local.visibility);
    return jsonResponse(local.tags, { headers: noStoreCacheHeaders() });
  }

  // Upstream-only packages report the upstream's (release-age filtered) tags.
  const upstreamTags = (yield* canReadUpstreamPackage(auth))
    ? yield* upstreamDistTags(auth.packageName.requestedName)
    : null;
  if (upstreamTags === null) {
    return yield* packageNotFound(PACKAGE_NOT_FOUND);
  }

  return jsonResponse(upstreamTags, { headers: noStoreCacheHeaders() });
});

/**
 * Reads the dist-tags of an upstream-only package from its abbreviated packument, so the existing
 * passthrough pipeline (ordered upstreams, release-age filtering, caching) applies. Conditional
 * headers are not forwarded.
 */
const upstreamDistTags = Effect.fn('upstreamDistTags')(function* (requestedName: string) {
  const synthetic = new Request(new URL(encodeURIComponent(requestedName), 'http://localhost/'), {
    headers: { Accept: 'application/vnd.npm.install-v1+json' },
  });
  const upstream = yield* fetchUpstreamPackageMetadata(requestedName, 'abbreviated', synthetic);
  if (upstream === null || !upstream.response.ok) {
    return null;
  }

  const text = yield* Effect.tryPromise({
    try: () => upstream.response.text(),
    catch: () => null,
  }).pipe(Effect.orElseSucceed(() => null));
  if (text === null) {
    return null;
  }

  const parsed = Schema.decodeOption(Schema.fromJsonString(Schema.JsonObject))(text);
  if (Option.isNone(parsed)) {
    return null;
  }

  const tags = parsed.value['dist-tags'];
  return Schema.is(Schema.JsonObject)(tags) ? tags : null;
});

/**
 * Counts a served tarball in Analytics Engine; never touches D1.
 */
function recordDownload(event: DownloadEvent) {
  return DownloadEvents.use((events) => events.record(event));
}

/**
 * Joins the two path segments of npm's scoped attachment path. A first segment that is not a scope
 * yields an empty name, which resolves to 404.
 */
function scopedTarballSegment(scope: string, tarballName: string): string {
  return SCOPED_ATTACHMENT_SCOPE_PATTERN.test(scope) ? `${scope}/${tarballName}` : '';
}

/**
 * Accepts npm's scoped attachment form (`@scope/pkg-1.0.0.tgz`) for tarballs stored under npmjs's
 * unscoped filename (`pkg-1.0.0.tgz`).
 */
function unscopedTarballName(tarballName: string, scope: string | null): string {
  return scope !== null && tarballName.toLowerCase().startsWith(`${scope}/`)
    ? tarballName.slice(scope.length + 1)
    : tarballName;
}

/**
 * Packument ETag: full and abbreviated documents are different representations of the same
 * revision, so each gets its own validator.
 */
function packumentEntityTag(metadataRev: string, mode: PackumentMode): string {
  return mode === 'abbreviated' ? `${metadataRev}-install` : metadataRev;
}

/**
 * Content type of a packument representation.
 */
function packumentContentType(mode: PackumentMode): string {
  return mode === 'abbreviated'
    ? 'application/vnd.npm.install-v1+json; charset=utf-8'
    : 'application/json; charset=utf-8';
}

/**
 * Checks If-None-Match against the entity tag format emitted by registry helpers.
 */
function requestMatchesEntityTag(
  ifNoneMatch: string | null | undefined,
  entityTag: string,
): boolean {
  if (ifNoneMatch === null || ifNoneMatch === undefined) {
    return false;
  }

  // Only an unquoted wildcard matches any representation. "*" is a literal tag.
  if (ifNoneMatch.trim() === '*') {
    return true;
  }

  return ifNoneMatch
    .split(',')
    .map((value) => normalizeEntityTag(value))
    .some((value) => value === entityTag);
}

/**
 * Normalizes weak and quoted entity tags before conditional response checks.
 */
function normalizeEntityTag(value: string): string {
  const trimmed = value.trim().replace(WEAK_ENTITY_TAG_PREFIX, '');
  return trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
}

export {
  handleListDistTags,
  handlePackageMetadata,
  handlePackageTarball,
  handlePackageVersion,
  handlePackageVisibility,
  PACKAGE_NOT_FOUND,
  scopedTarballSegment,
  unscopedTarballName,
};

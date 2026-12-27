import type {
  AbbreviatedPackument,
  JsonObject as NpmJsonObject,
  JsonValue as NpmJsonValue,
} from '@tarlane/npm';
import type { Schema } from 'effect';

import type { JsonRecord } from '../runtime/json.ts';

import { errorResponse } from '../http/errors.ts';
import { asJsonRecord, isJsonRecord } from '../runtime/json.ts';
import { upstreamEntityTag } from './cache.ts';

/**
 * Trailing slashes of a configured public URL, removed before a path is appended.
 */
const TRAILING_SLASHES_PATTERN = /\/+$/u;

/**
 * Maximum nesting depth accepted when converting an upstream JSON object for abbreviation.
 */
const MAX_NPM_JSON_DEPTH = 64;

/**
 * Query parameter carrying the HMAC-SHA-256 signature for an `npm_upstream` pin.
 */
export const UPSTREAM_PIN_SIG_PARAM = 'npm_upstream_sig';

/**
 * Rewrites remote packument tarball URLs to route through this registry.
 */
export function rewritePackumentTarballs(
  publicUrl: string,
  body: JsonRecord,
  packageName: string,
  ...target: [registryId: string, pinSignatures?: ReadonlyMap<string, string>]
): JsonRecord {
  const [registryId, pinSignatures] = target;
  const versions = shallowRecord(body.versions);
  const rewrittenVersions = Object.fromEntries(
    Object.entries(versions).map(([version, manifest]) => [
      version,
      isJsonRecord(manifest)
        ? rewriteManifestTarball(
            publicUrl,
            manifest,
            packageName,
            registryId,
            version,
            pinSignatures,
          )
        : manifest,
    ]),
  );
  return {
    ...body,
    versions: rewrittenVersions,
  };
}

/**
 * Rewrites a remote version manifest tarball URL to route through this registry.
 *
 * Fails closed: when `dist.tarball` is present as a string that cannot be normalized to a safe
 * tarball filename, `dist.tarball` is stripped rather than left pointing at an arbitrary upstream
 * URL.
 */
export function rewriteManifestTarball(
  publicUrl: string,
  body: JsonRecord,
  packageName: string,
  ...target: [registryId: string, version?: string, pinSignatures?: ReadonlyMap<string, string>]
): JsonRecord {
  const [registryId, version, pinSignatures] = target;
  const dist = shallowRecord(body.dist);
  const remoteTarball = typeof dist.tarball === 'string' ? dist.tarball : null;
  if (remoteTarball === null) {
    return body;
  }

  const tarballName = remoteTarballName(remoteTarball);
  if (tarballName === null) {
    const sanitizedDist = Object.fromEntries(
      Object.entries(dist).filter(([key]) => key !== 'tarball'),
    );
    return {
      ...body,
      dist: sanitizedDist,
    };
  }

  return {
    ...body,
    dist: {
      ...dist,
      tarball: localTarballUrl({
        publicUrl,
        packageName,
        tarballName,
        registryId,
        version,
        upstreamSig: pinSignatures?.get(tarballName),
      }),
    },
  };
}

/**
 * Collects every valid remote tarball filename referenced in a packument or single version manifest
 * so callers can sign `npm_upstream` hints before synchronous rewriting.
 */
export function collectRemoteTarballNames(body: JsonRecord): Array<string> {
  const names = new Set<string>();
  const directDist = isJsonRecord(body.dist) ? body.dist : null;
  if (directDist !== null && typeof directDist.tarball === 'string') {
    const name = remoteTarballName(directDist.tarball);
    if (name !== null) {
      names.add(name);
    }
  }

  const versions = isJsonRecord(body.versions) ? body.versions : null;
  if (versions !== null) {
    for (const manifest of Object.values(versions)) {
      if (!isJsonRecord(manifest) || !isJsonRecord(manifest.dist)) {
        continue;
      }

      if (typeof manifest.dist.tarball === 'string') {
        const name = remoteTarballName(manifest.dist.tarball);
        if (name !== null) {
          names.add(name);
        }
      }
    }
  }

  return [...names];
}

/**
 * Mutable JSON object shape accepted as both `NpmJsonValue` and `NpmJsonObject`.
 */
type MutableNpmJsonObject = { [key: string]: NpmJsonValue };

/**
 * One frame on the explicit work stack used by {@link toNpmJsonObject}.
 */
type NpmJsonWorkItem =
  | {
      readonly kind: 'object';
      readonly source: JsonRecord;
      readonly target: MutableNpmJsonObject;
      readonly depth: number;
    }
  | {
      readonly kind: 'array';
      readonly source: ReadonlyArray<Schema.Json>;
      readonly target: Array<NpmJsonValue>;
      readonly depth: number;
    };

/**
 * Assigns an own enumerable property without invoking prototype setters such as `__proto__`.
 */
function setOwnProperty(target: MutableNpmJsonObject, key: string, value: NpmJsonValue): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * Converts one JSON child value and enqueues container children onto `stack` while enforcing
 * `maxDepth`.
 */
function convertChildJsonValue(
  entry: Schema.Json,
  nextDepth: number,
  maxDepth: number,
  stack: Array<NpmJsonWorkItem>,
): NpmJsonValue {
  if (entry === null || typeof entry !== 'object') {
    return entry;
  }

  if (nextDepth > maxDepth) {
    throw new RangeError('upstream metadata nesting depth exceeded');
  }

  if (Array.isArray(entry)) {
    const nextArray: Array<NpmJsonValue> = [];
    stack.push({ kind: 'array', source: entry, target: nextArray, depth: nextDepth });
    return nextArray;
  }

  const nextObject: MutableNpmJsonObject = {};
  if (isJsonRecord(entry)) {
    stack.push({ kind: 'object', source: entry, target: nextObject, depth: nextDepth });
  }

  return nextObject;
}

/**
 * Iteratively converts a {@link JsonRecord} into the mutable `JsonObject` expected by
 * `@tarlane/npm`, enforcing a strict nesting depth ceiling without recursive JS stack growth.
 */
export function toNpmJsonObject(record: JsonRecord, maxDepth = MAX_NPM_JSON_DEPTH): NpmJsonObject {
  const root: MutableNpmJsonObject = {};
  const stack: Array<NpmJsonWorkItem> = [
    { kind: 'object', source: record, target: root, depth: 1 },
  ];
  for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
    const nextDepth = current.depth + 1;
    if (current.kind === 'object') {
      for (const [key, entry] of Object.entries(current.source)) {
        setOwnProperty(
          current.target,
          key,
          convertChildJsonValue(entry, nextDepth, maxDepth, stack),
        );
      }
    } else {
      for (const entry of current.source) {
        current.target.push(convertChildJsonValue(entry, nextDepth, maxDepth, stack));
      }
    }
  }

  return root;
}

/**
 * Converts an abbreviated packument interface value to a {@link JsonRecord}.
 */
export function abbreviatedPackumentToJsonObject(packument: AbbreviatedPackument): JsonRecord {
  const result: Record<string, Schema.Json> = {
    name: packument.name,
    'dist-tags': packument['dist-tags'],
    versions: packument.versions,
  };
  if (packument.modified !== undefined) {
    result.modified = packument.modified;
  }

  // Clients that wait for a release age read the publish times.
  if (packument.time !== undefined) {
    result.time = packument.time;
  }

  return result;
}

/**
 * Extracts the tarball filename from a remote HTTP(S) npm tarball URL, or returns null when the URL
 * is malformed, non-HTTP(S), or yields an empty, path-separator, or dot-segment filename.
 */
function remoteTarballName(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null;
    }

    const name = url.pathname.split('/').at(-1);
    if (name === undefined || name.length === 0) {
      return null;
    }

    const decoded = decodeURIComponent(name);
    if (decoded.length === 0 || decoded === '.' || decoded === '..' || decoded.includes('/')) {
      return null;
    }

    return decoded;
  } catch {
    return null;
  }
}

/**
 * Parameters for building a rewritten local tarball URL.
 */
type LocalTarballUrlInput = {
  /**
   * Public base URL of this registry.
   */
  publicUrl: string;

  /**
   * Normalized package name.
   */
  packageName: string;

  /**
   * Tarball filename extracted from the upstream URL.
   */
  tarballName: string;

  /**
   * Upstream registry id to pin on the query string.
   */
  registryId: string;

  /**
   * Concrete version to pin when known.
   */
  version?: string | undefined;

  /**
   * Optional HMAC-SHA-256 signature authenticating the `npm_upstream` pin.
   */
  upstreamSig?: string | undefined;
};

/**
 * Builds a rewritten local tarball URL pinned to the upstream registry id.
 */
function localTarballUrl(input: LocalTarballUrlInput): string {
  const base = input.publicUrl.replace(TRAILING_SLASHES_PATTERN, '');
  const url = `${base}/${encodeURIComponent(input.packageName)}/-/${encodeURIComponent(input.tarballName)}`;
  const params = new URLSearchParams({ npm_upstream: input.registryId });

  if (input.version !== undefined) {
    params.set('npm_version', input.version);
  }

  if (input.upstreamSig !== undefined) {
    params.set(UPSTREAM_PIN_SIG_PARAM, input.upstreamSig);
  }

  return `${url}?${params.toString()}`;
}

/**
 * Converts a JSON value to a shallow copy of its record, or an empty record.
 */
function shallowRecord(value: Schema.Json | undefined): JsonRecord {
  return { ...asJsonRecord(value) };
}

/**
 * Builds the upstream request headers that are safe to forward.
 */
export function upstreamMetadataRequestHeaders(
  request: Request,
  options: {
    accept?: string | undefined;
    ifNoneMatch: string | null;
  },
): Headers {
  const headers = new Headers();
  const accept = options.accept ?? request.headers.get('Accept');
  const { ifNoneMatch } = options;
  const userAgent = request.headers.get('User-Agent');
  if (accept !== null) {
    headers.set('Accept', accept);
  }

  if (ifNoneMatch !== null) {
    headers.set('If-None-Match', ifNoneMatch);
  }

  if (userAgent !== null) {
    headers.set('User-Agent', userAgent);
  }

  return headers;
}

/**
 * Builds local metadata cache headers for an upstream metadata response.
 */
export function upstreamMetadataHeaders(
  upstreamHeaders: Headers,
  contentType: string,
  vary: string,
  identity: string | null,
): Headers {
  const headers = new Headers();
  const etag = upstreamHeaders.get('ETag');
  headers.set('Cache-Control', 'private, max-age=0, must-revalidate');
  headers.set('Content-Type', contentType);
  headers.set('Vary', vary);
  if (identity !== null && etag !== null) {
    headers.set('ETag', upstreamEntityTag(identity, etag));
  }

  return headers;
}

/**
 * Creates the generic upstream failure response.
 */
export function upstreamErrorResponse(): Response {
  return errorResponse(502, 'bad_gateway', 'upstream registry request failed', 'E_UPSTREAM_FAILED');
}

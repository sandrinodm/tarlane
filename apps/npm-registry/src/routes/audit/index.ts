import type { PackageName } from '@tarlane/npm';

import { organizations, packages } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { isValidSemverVersion, parsePackageName } from '@tarlane/npm';
import { IncomingRequest } from '@tarlane/workers';
import { Effect, Option, Schema } from 'effect';

import { requireToken } from '../../auth/tokens.ts';
import { noStoreCacheHeaders } from '../../http/cache.ts';
import { errorResponse } from '../../http/errors.ts';
import { RegistryConfig } from '../../runtime/config.ts';
import { RegistryError } from '../../runtime/errors.ts';
import { getNpmPassthroughConfig } from '../../upstreams/config.ts';
import {
  BoundedTextBuffer,
  fetchUpstreamText,
  isWithinJsonBounds,
  parseJsonObject,
  UPSTREAM_SMALL_DOCUMENT_MAX_BYTES,
} from '../../upstreams/http.ts';

/**
 * Maximum accepted size of a bulk advisory request body after decompression.
 */
const MAX_BULK_AUDIT_BODY_BYTES = 1024 * 1024;

/**
 * Maximum number of distinct packages accepted in one bulk advisory request.
 */
const MAX_BULK_AUDIT_PACKAGES = 2000;

/**
 * Maximum number of distinct scopes accepted in one bulk advisory request.
 */
const MAX_BULK_AUDIT_SCOPES = 500;

/**
 * Maximum number of versions listed for any single package in a bulk advisory request.
 */
const MAX_BULK_AUDIT_VERSIONS_PER_PACKAGE = 200;

/**
 * Maximum total version entries across all packages in one bulk advisory request.
 */
const MAX_BULK_AUDIT_TOTAL_VERSIONS = 5000;

/**
 * Maximum string length of a single version string in a bulk advisory request.
 */
const MAX_BULK_AUDIT_VERSION_LENGTH = 256;

/**
 * Strict schema for npm bulk advisory request payloads (`{ "<pkg>": ["<semver>", ...] }`).
 */
const BulkAuditPayloadSchema = Schema.Record(Schema.String, Schema.Array(Schema.String));

/**
 * Decodes a validated bulk advisory JSON string directly into `Record<string,
 * ReadonlyArray<string>>` without running `Schema.Json`'s WeakMap tree validator.
 */
const decodeBulkAuditPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(BulkAuditPayloadSchema),
);

/**
 * Validated bulk advisory entry paired with its parsed npm package identity.
 */
type ValidatedAuditEntry = {
  /**
   * Package name as sent by the npm client.
   */
  readonly name: string;

  /**
   * Parsed package identity.
   */
  readonly parsed: PackageName;

  /**
   * Validated semver version list.
   */
  readonly versions: ReadonlyArray<string>;
};

/**
 * Error raised when reading a bulk advisory body hits the byte ceiling.
 */
class BulkAuditTooLarge extends Schema.TaggedError<BulkAuditTooLarge>()('BulkAuditTooLarge', {}) {}

/**
 * Error raised when a bulk advisory body cannot be decoded (for example malformed gzip).
 */
class BulkAuditMalformedBody extends Schema.TaggedError<BulkAuditMalformedBody>()(
  'BulkAuditMalformedBody',
  {},
) {}

/**
 * Handles `POST /-/npm/v1/security/advisories/bulk`.
 */
export const handleBulkAudit = requireToken.pipe(
  Effect.flatMap((token) =>
    token.canRead === 1
      ? handleBulkAdvisories()
      : Effect.fail(RegistryError.forbidden('token cannot read packages')),
  ),
);

/**
 * Handles `POST /-/npm/v1/security/audits/quick`: always not implemented.
 */
export const handleQuickAudit = requireToken.pipe(Effect.map(() => auditNotImplementedResponse()));

/**
 * Builds the explicit audit compatibility failure returned by unsupported advisory routes.
 */
function auditNotImplementedResponse(): Response {
  const response = errorResponse(
    501,
    'not_implemented',
    'npm audit needs advisories from an upstream registry; ' +
      'enable npm passthrough in the dashboard',
    'E_AUDIT_NOT_IMPLEMENTED',
  );
  const headers = noStoreCacheHeaders();
  for (const [name, value] of headers) {
    response.headers.set(name, value);
  }

  return response;
}

/**
 * Upstream path of npm's bulk advisory endpoint.
 */
const BULK_ADVISORY_PATH = '-/npm/v1/security/advisories/bulk';

/**
 * D1 bound-parameter budget per lookup of local package names or scopes.
 */
const LOCAL_NAME_LOOKUP_CHUNK = 90;

/**
 * Builds a 400 bulk-audit validation error.
 */
function auditInvalid(reason: string): RegistryError {
  return RegistryError.create(400, 'audit_invalid', reason, 'E_AUDIT_INVALID');
}

/**
 * Reads and incrementally UTF-8 decodes a plain or gzipped bulk advisory body within `maxBytes`
 * without double-buffering the decompressed payload.
 */
const readBulkAuditText = Effect.fnUntraced(function* (request: Request, maxBytes: number) {
  const encoding = request.headers.get('Content-Encoding')?.trim().toLowerCase() ?? '';
  if (encoding !== '' && encoding !== 'identity' && encoding !== 'gzip') {
    return yield* auditInvalid('unsupported content encoding');
  }

  if (encoding !== 'gzip') {
    const declared = Number(request.headers.get('Content-Length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      return yield* RegistryError.create(
        413,
        'payload_too_large',
        `request body exceeds ${maxBytes} bytes`,
        'E_PAYLOAD_TOO_LARGE',
      );
    }
  }

  const stream = request.body;
  if (stream === null) {
    return '';
  }

  const source: ReadableStream<unknown> =
    encoding === 'gzip' ? stream.pipeThrough(new DecompressionStream('gzip')) : stream;
  return yield* Effect.tryPromise({
    try: () => readStreamIntoBoundedText(source, maxBytes),
    catch: (cause) => (Schema.is(BulkAuditTooLarge)(cause) ? cause : new BulkAuditMalformedBody()),
  }).pipe(
    Effect.catchTags({
      BulkAuditTooLarge: () =>
        Effect.fail(
          RegistryError.create(
            413,
            'payload_too_large',
            `request body exceeds ${maxBytes} bytes`,
            'E_PAYLOAD_TOO_LARGE',
          ),
        ),
      BulkAuditMalformedBody: () => Effect.fail(auditInvalid('request body could not be decoded')),
    }),
  );
});

/**
 * Streams a plain or decompressed request body into a bounded incremental UTF-8 text buffer.
 */
async function readStreamIntoBoundedText(
  stream: ReadableStream<unknown>,
  maxBytes: number,
): Promise<string> {
  const buffer = new BoundedTextBuffer(maxBytes);
  const sink = new WritableStream<unknown>({
    write(value) {
      if (!ArrayBuffer.isView(value)) {
        return;
      }

      const chunk = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      if (!buffer.append(chunk)) {
        throw new BulkAuditTooLarge();
      }
    },
  });
  await stream.pipeTo(sink);
  return buffer.text();
}

/**
 * Parses and strictly validates a bulk advisory payload before any database or upstream lookup.
 */
const parseBulkAuditEntries = Effect.fnUntraced(function* (text: string) {
  const withinBounds = isWithinJsonBounds(text, {
    maxDepth: 2,
    maxContainers: MAX_BULK_AUDIT_PACKAGES + 1,
    // Keys and containers count as values: the document itself, a name and an array per package,
    // and every version.
    maxValues: 1 + 2 * MAX_BULK_AUDIT_PACKAGES + MAX_BULK_AUDIT_TOTAL_VERSIONS,
  });
  if (!withinBounds) {
    return yield* auditInvalid('bulk advisory payload exceeds structural limits');
  }

  const decoded = decodeBulkAuditPayload(text);
  if (Option.isNone(decoded)) {
    return yield* auditInvalid('bulk advisory payload must map package names to version arrays');
  }

  const rawEntries = Object.entries(decoded.value);
  if (rawEntries.length > MAX_BULK_AUDIT_PACKAGES) {
    return yield* auditInvalid(`bulk advisory payload exceeds ${MAX_BULK_AUDIT_PACKAGES} packages`);
  }

  const entries: Array<ValidatedAuditEntry> = [];
  const scopes = new Set<string>();
  let totalVersions = 0;

  for (const [name, versions] of rawEntries) {
    const parsed = parsePackageName(encodeURIComponent(name));
    if (parsed === null) {
      return yield* auditInvalid('bulk advisory payload contains an invalid package name');
    }

    if (versions.length === 0 || versions.length > MAX_BULK_AUDIT_VERSIONS_PER_PACKAGE) {
      return yield* auditInvalid(
        `each package in bulk advisory payload must list 1 to ${MAX_BULK_AUDIT_VERSIONS_PER_PACKAGE} versions`,
      );
    }

    totalVersions += versions.length;
    if (totalVersions > MAX_BULK_AUDIT_TOTAL_VERSIONS) {
      return yield* auditInvalid(
        `bulk advisory payload exceeds ${MAX_BULK_AUDIT_TOTAL_VERSIONS} total versions`,
      );
    }

    for (const version of versions) {
      if (version.length > MAX_BULK_AUDIT_VERSION_LENGTH || !isValidSemverVersion(version)) {
        return yield* auditInvalid('bulk advisory payload contains an invalid version string');
      }
    }

    if (parsed.scope !== null) {
      scopes.add(parsed.scope);
      if (scopes.size > MAX_BULK_AUDIT_SCOPES) {
        return yield* auditInvalid(`bulk advisory payload exceeds ${MAX_BULK_AUDIT_SCOPES} scopes`);
      }
    }

    entries.push({ name, parsed, versions });
  }

  return entries;
});

/**
 * Forwards a bulk advisory lookup to the first passthrough upstream that answers it.
 *
 * Local packages, locally owned scopes, and scopes routed to dedicated registries are excluded from
 * general advisory lookups.
 */
const handleBulkAdvisories = Effect.fnUntraced(function* () {
  const passthrough = yield* getNpmPassthroughConfig;
  // Advisory lookups carry many package names at once, so only upstreams
  // that may serve any package receive them.
  const config = {
    ...passthrough,
    upstreams: passthrough.upstreams.filter((upstream) => upstream.scopes.length === 0),
  };
  if (!config.enabled || config.upstreams.length === 0) {
    return auditNotImplementedResponse();
  }

  const request = yield* IncomingRequest;
  const { maxJsonBodyBytes } = yield* RegistryConfig;
  // The limit applies to decompressed bytes, so a small gzip bomb cannot expand
  // to the publish-sized JSON limit.
  const text = yield* readBulkAuditText(
    request,
    Math.min(maxJsonBodyBytes, MAX_BULK_AUDIT_BODY_BYTES),
  );
  const entries = yield* parseBulkAuditEntries(text);

  const { dedicatedScopes } = passthrough;
  const publicPayload = yield* publicAdvisoryPayload(entries, dedicatedScopes);
  if (Object.keys(publicPayload).length === 0) {
    return auditJsonResponse('{}');
  }

  const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'application/json' });
  const userAgent = request.headers.get('User-Agent');
  if (userAgent !== null) {
    headers.set('User-Agent', userAgent);
  }

  const encodedPayload = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
    publicPayload,
  ).pipe(Effect.orDie);
  for (const upstream of config.upstreams) {
    const { response, text: upstreamText } = yield* fetchUpstreamText(
      upstream,
      BULK_ADVISORY_PATH,
      headers,
      { method: 'POST', body: encodedPayload },
      UPSTREAM_SMALL_DOCUMENT_MAX_BYTES,
    );
    // An error page sent with status 200 is a failure too: npm could not read it.
    if (upstreamText !== null && parseJsonObject(upstreamText) !== null) {
      return auditJsonResponse(upstreamText);
    }

    if (upstream.onError !== 'continue' && response.status !== 404) {
      break;
    }
  }

  return yield* RegistryError.create(
    502,
    'bad_gateway',
    'upstream advisory request failed',
    'E_UPSTREAM_FAILED',
  );
});

/**
 * Removes local packages and names reserved for local or dedicated scope routing using batched D1
 * lookups.
 */
const publicAdvisoryPayload = Effect.fnUntraced(function* (
  entries: ReadonlyArray<ValidatedAuditEntry>,
  dedicatedScopes: ReadonlySet<string>,
) {
  const candidateScopes = [
    ...new Set(
      entries.flatMap((entry) =>
        entry.parsed.scope !== null && !dedicatedScopes.has(entry.parsed.scope)
          ? [entry.parsed.scope]
          : [],
      ),
    ),
  ];
  const excludedScopes = new Set(dedicatedScopes);
  if (candidateScopes.length > 0) {
    const locallyOwned = yield* findLocallyOwnedScopes(candidateScopes);
    for (const scope of locallyOwned) {
      excludedScopes.add(scope);
    }
  }

  const remaining = entries.filter(
    (entry) => entry.parsed.scope === null || !excludedScopes.has(entry.parsed.scope),
  );
  const localNames = yield* findLocalPackageNames([
    ...new Set(remaining.map((entry) => entry.parsed.normalizedName)),
  ]);
  return Object.fromEntries(
    remaining.flatMap((entry) =>
      localNames.has(entry.parsed.normalizedName) ? [] : ([[entry.name, entry.versions]] as const),
    ),
  );
});

/**
 * Returns which of the given scopes belong to local organizations or already hold local packages,
 * using chunked IN queries instead of per-scope lookups.
 */
const findLocallyOwnedScopes = Effect.fnUntraced(function* (scopes: ReadonlyArray<string>) {
  const database = yield* Database;
  const owned = new Set<string>();
  for (const chunk of Sql.chunk(scopes, LOCAL_NAME_LOOKUP_CHUNK)) {
    const [orgRows, packageRows] = yield* database.query('audit.localScopes', (db) =>
      Sql.batch(db, [
        Sql.rows(
          { scope: organizations.fields.scope },
          db`SELECT "npm_organizations"."scope"
FROM "npm_organizations"
WHERE "npm_organizations"."scope" IN ${Sql.list(chunk)}`,
        ),
        Sql.rows(
          { scope: packages.fields.scope },
          db`SELECT DISTINCT "npm_packages"."scope"
FROM "npm_packages"
WHERE "npm_packages"."scope" IN ${Sql.list(chunk)}`,
        ),
      ]),
    );
    for (const row of orgRows) {
      owned.add(row.scope);
    }

    for (const row of packageRows) {
      if (row.scope !== null) {
        owned.add(row.scope);
      }
    }
  }

  return owned;
});

/**
 * Returns which of the given normalized names are published here.
 */
const findLocalPackageNames = Effect.fnUntraced(function* (normalizedNames: ReadonlyArray<string>) {
  const database = yield* Database;
  const found = new Set<string>();
  for (const chunk of Sql.chunk(normalizedNames, LOCAL_NAME_LOOKUP_CHUNK)) {
    const rows = yield* database.query('audit.localPackages', (db) =>
      Sql.rows(
        { name: packages.fields.normalizedName },
        db`SELECT "npm_packages"."normalized_name" AS "name"
FROM "npm_packages"
WHERE "npm_packages"."normalized_name" IN ${Sql.list(chunk)}`,
      ),
    );
    for (const row of rows) {
      found.add(row.name);
    }
  }

  return found;
});

/**
 * Wraps advisory JSON with no-store caching.
 */
function auditJsonResponse(body: string): Response {
  return new Response(body, { status: 200, headers: noStoreCacheHeaders() });
}

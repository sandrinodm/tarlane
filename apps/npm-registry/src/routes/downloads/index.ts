import { decodePackageSegment } from '@tarlane/npm';
import { DateTime, Effect, Schema } from 'effect';

import type { DownloadPeriod } from '../../downloads/stats.ts';

import { authorizePackageRead } from '../../auth/package-read.ts';
import { getDailyDownloads, parseDownloadPeriod } from '../../downloads/stats.ts';
import { noStoreCacheHeaders } from '../../http/cache.ts';
import { jsonResponse } from '../../http/responses.ts';
import { RegistryConfig } from '../../runtime/config.ts';
import { RegistryError } from '../../runtime/errors.ts';

/**
 * Most package names one bulk request may name, matching npm.
 */
const MAX_BULK_PACKAGES = 128;

/**
 * Concurrent Analytics Engine queries issued for one bulk request.
 */
const BULK_QUERY_CONCURRENCY = 4;

/**
 * Statuses that make a bulk entry answer null: the package is missing, or the caller may not read
 * it.
 */
const UNREADABLE_PACKAGE_STATUSES = new Set([401, 403, 404]);

/**
 * Point endpoints answer one total; range endpoints answer the daily counts.
 */
type DownloadKind = 'point' | 'range';

/**
 * Rejects registry-wide totals, which would expose private package activity.
 */
function aggregateUnsupported(): Response {
  return RegistryError.create(
    400,
    'invalid_request',
    'registry-wide download totals are not available; name a package or a comma-separated list ' +
      `of up to ${MAX_BULK_PACKAGES} unscoped packages`,
    'E_INVALID_REQUEST',
  ).toResponse();
}

/**
 * Handles the point and range download endpoints.
 *
 * A comma in the package segment requests several unscoped packages at once. The response maps each
 * requested name to its counts, or to null when the package is missing or the caller cannot read
 * it.
 */
const handleDownloads = Effect.fn('handleDownloads')(function* (
  kind: DownloadKind,
  periodSegment: string,
  packageSegment: string,
) {
  const period = yield* readDownloadPeriod(periodSegment);
  const packageName = decodePackageSegment(packageSegment);
  if (packageName === null) {
    const { privateNotFoundMode } = yield* RegistryConfig;
    return yield* RegistryError.notFound(
      privateNotFoundMode === 'reveal' ? 'package not found' : 'not found',
    );
  }

  if (packageName.includes(',')) {
    return yield* bulkDownloads(kind, period, packageName);
  }

  const auth = yield* authorizePackageRead(encodeURIComponent(packageName));
  if (auth.visibility === null) {
    const { privateNotFoundMode } = yield* RegistryConfig;
    return yield* RegistryError.notFound(
      privateNotFoundMode === 'reveal' ? 'package not found' : 'not found',
    );
  }

  const body = yield* downloadResponseBody(kind, period, auth.packageName.name);
  return jsonResponse(body, { headers: noStoreCacheHeaders() });
});

/**
 * Decodes and parses the period segment. A malformed escape is a client error, not a defect: it
 * fails the period check the same way an unknown period does.
 */
const readDownloadPeriod = Effect.fnUntraced(function* (periodSegment: string) {
  const decodedPeriod = decodePackageSegment(periodSegment);
  const now = DateTime.toDateUtc(yield* DateTime.now);
  const period = decodedPeriod === null ? null : parseDownloadPeriod(decodedPeriod, now);
  if (period === null) {
    return yield* RegistryError.create(
      400,
      'invalid_request',
      'download period is invalid',
      'E_INVALID_REQUEST',
    );
  }

  return period;
});

/**
 * Answers the counts of several unscoped packages, keyed by requested name.
 */
const bulkDownloads = Effect.fnUntraced(function* (
  kind: DownloadKind,
  period: DownloadPeriod,
  packageName: string,
) {
  const names = yield* bulkPackageNames(packageName);
  const entries = yield* Effect.forEach(
    names,
    (name) => downloadBody(kind, period, name).pipe(Effect.map((body) => [name, body] as const)),
    { concurrency: BULK_QUERY_CONCURRENCY },
  );
  return jsonResponse(Object.fromEntries(entries), { headers: noStoreCacheHeaders() });
});

/**
 * Splits a comma-separated list into distinct, trimmed names. Rejects an empty or oversized list
 * and any scoped package.
 */
const bulkPackageNames = Effect.fnUntraced(function* (packageName: string) {
  const names = [
    ...new Set(
      packageName
        .split(',')
        .map((name) => name.trim())
        .filter((name) => name.length > 0),
    ),
  ];
  if (names.length === 0 || names.length > MAX_BULK_PACKAGES) {
    return yield* RegistryError.create(
      400,
      'invalid_request',
      `bulk download queries accept 1 to ${MAX_BULK_PACKAGES} package names`,
      'E_INVALID_REQUEST',
    );
  }

  if (names.some((name) => name.startsWith('@') || name.includes('/'))) {
    return yield* RegistryError.create(
      400,
      'invalid_request',
      'bulk download queries do not support scoped packages',
      'E_INVALID_REQUEST',
    );
  }

  return names;
});

/**
 * Reads one bulk entry, answering null for missing or unreadable packages.
 */
const downloadBody = Effect.fn('downloadBody')(function* (
  kind: DownloadKind,
  period: DownloadPeriod,
  name: string,
) {
  const auth = yield* authorizePackageRead(encodeURIComponent(name)).pipe(
    Effect.catchIf(
      (error): error is RegistryError =>
        Schema.is(RegistryError)(error) && UNREADABLE_PACKAGE_STATUSES.has(error.status),
      () => Effect.succeed(null),
    ),
  );
  if (auth === null || auth.visibility === null) {
    return null;
  }

  return yield* downloadResponseBody(kind, period, auth.packageName.name);
});

/**
 * Builds the npm-shaped point or range body for one authorized package.
 */
const downloadResponseBody = Effect.fn('downloadResponseBody')(function* (
  kind: DownloadKind,
  period: DownloadPeriod,
  name: string,
) {
  const days = yield* getDailyDownloads(name, period);
  return kind === 'point'
    ? {
        downloads: days.reduce((total, day) => total + day.downloads, 0),
        start: period.start,
        end: period.end,
        package: name,
      }
    : { start: period.start, end: period.end, package: name, downloads: days };
});

export { aggregateUnsupported, handleDownloads };

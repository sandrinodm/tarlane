import { Effect } from 'effect';

import { authenticateIncomingRequest } from '../../auth/tokens.ts';
import { readableVisibilityFilter } from '../../auth/visibility-filter.ts';
import { noStoreCacheHeaders } from '../../http/cache.ts';
import { jsonResponse } from '../../http/responses.ts';
import {
  latestChangeSeq,
  listAllPackages,
  listPackageChanges,
  MAX_CHANGES_LIMIT,
} from '../../packages/changes.ts';
import { RegistryError } from '../../runtime/errors.ts';
import { strictQueryInteger } from '../../runtime/query.ts';

/**
 * Page size of `GET /_changes` when the caller omits `limit`.
 */
const DEFAULT_CHANGES_LIMIT = 100;

/**
 * Milliseconds in one second, for converting the `startkey` timestamp to Unix seconds.
 */
const MILLIS_PER_SECOND = 1000;

/**
 * Handles `GET /_changes?since=<seq|now>&limit=<n>`.
 */
const handleChanges = Effect.fn('handleChanges')(function* (
  sinceParam: string | undefined,
  limitParam: string | undefined,
) {
  const since = sinceParam === 'now' ? yield* latestChangeSeq : parseNonNegative(sinceParam, 0);
  const limit = parseNonNegative(limitParam, DEFAULT_CHANGES_LIMIT);
  const sinceIsMissing = since === null;
  const limitIsInvalid = limit === null || limit < 1 || limit > MAX_CHANGES_LIMIT;
  if (sinceIsMissing || limitIsInvalid) {
    return yield* RegistryError.create(
      400,
      'invalid_request',
      'since or limit is invalid',
      'E_INVALID_REQUEST',
    );
  }

  const filter = yield* readableVisibilityFilter(yield* authenticateIncomingRequest);
  const changes = yield* listPackageChanges(filter, since, limit);
  return jsonResponse(changes, { headers: noStoreCacheHeaders() });
});

/**
 * Handles `GET /-/all` and `GET /-/all/since?startkey=<ms>`.
 */
const handleAll = Effect.fn('handleAll')(function* (startkey: string | null) {
  const sinceMs = startkey === null ? null : parseNonNegative(startkey, Number.NaN);
  if (startkey !== null && (sinceMs === null || Number.isNaN(sinceMs))) {
    return yield* RegistryError.create(
      400,
      'invalid_request',
      'startkey must be a timestamp',
      'E_INVALID_REQUEST',
    );
  }

  const filter = yield* readableVisibilityFilter(yield* authenticateIncomingRequest);
  const sinceSeconds = sinceMs === null ? null : Math.floor(sinceMs / MILLIS_PER_SECOND);
  const body = yield* listAllPackages(filter, sinceSeconds);
  return jsonResponse(body, { headers: noStoreCacheHeaders() });
});

/**
 * Parses a non-negative integer query value; missing values use the fallback.
 */
function parseNonNegative(value: string | undefined, fallback: number): number | null {
  return strictQueryInteger(value, fallback);
}

export { handleAll, handleChanges };

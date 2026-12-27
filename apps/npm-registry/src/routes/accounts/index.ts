import { IncomingRequest } from '@tarlane/workers';
import { Effect } from 'effect';

import { requireToken } from '../../auth/tokens.ts';
import { noStoreCacheHeaders } from '../../http/cache.ts';
import { jsonResponse } from '../../http/responses.ts';
import { getProfile, listOwnedTokens } from '../../packages/accounts.ts';
import { RegistryConfig } from '../../runtime/config.ts';
import { RegistryError } from '../../runtime/errors.ts';

/**
 * Page size used when `npm token list` omits `perPage`.
 */
const DEFAULT_TOKENS_PER_PAGE = 10;

/**
 * Handles `npm token list`, following npm's page and perPage parameters.
 */
export const handleListTokens = Effect.gen(function* () {
  const request = yield* IncomingRequest;
  const token = yield* requireToken;
  const url = new URL(request.url);
  const result = yield* listOwnedTokens(token, {
    page: queryInteger(url.searchParams.get('page'), 0),
    perPage: queryInteger(url.searchParams.get('perPage'), DEFAULT_TOKENS_PER_PAGE),
  });
  const urls: Record<string, string> = {};
  if (result.hasNext) {
    // npm only sends the token to the configured registry host, so the next
    // page must be on the public URL, not whatever origin reached the Worker.
    const { publicUrl } = yield* RegistryConfig;
    const next = new URL(url.pathname, publicUrl.length > 0 ? publicUrl : url.origin);
    next.searchParams.set('page', String(result.page + 1));
    next.searchParams.set('perPage', String(result.perPage));
    urls.next = next.href;
  }

  return jsonResponse(
    { objects: result.objects, total: result.total, urls },
    { headers: noStoreCacheHeaders() },
  );
});

/**
 * Handles `npm profile get`.
 */
export const handleGetProfile = Effect.gen(function* () {
  const token = yield* requireToken;
  return jsonResponse(yield* getProfile(token), { headers: noStoreCacheHeaders() });
});

/**
 * Requires a token, then explains that the operation lives in the dashboard.
 */
export function dashboardOnly(reason: string) {
  return requireToken.pipe(
    Effect.andThen(() =>
      Effect.fail(RegistryError.create(501, 'not_implemented', reason, 'E_DASHBOARD_ONLY')),
    ),
  );
}

/**
 * Parses a non-negative integer query value with a default.
 */
function queryInteger(value: string | null, fallback: number): number {
  const parsed = value === null ? Number.NaN : Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Handles `GET /-/user/:couchUser`: users are never exposed.
 */
export const handleCouchUser = requireToken.pipe(
  Effect.andThen(() =>
    Effect.fail(
      RegistryError.notFound(
        'npm owners are not used; grant package access with tokens in the Tarlane dashboard',
      ),
    ),
  ),
);

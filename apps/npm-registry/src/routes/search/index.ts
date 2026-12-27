import { Effect, Schema } from 'effect';

import type { SearchResult } from '../../packages/search/index.ts';

import { authenticateIncomingRequest } from '../../auth/tokens.ts';
import { readableVisibilityFilter } from '../../auth/visibility-filter.ts';
import { noStoreCacheHeaders } from '../../http/cache.ts';
import { errorResponse } from '../../http/errors.ts';
import { jsonResponse } from '../../http/responses.ts';
import { MAX_SEARCH_TEXT_LENGTH, Search } from '../../packages/search/index.ts';
import { QueryInteger } from '../../runtime/query.ts';

/**
 * Largest search page npm's public registry returns.
 */
const MAX_SEARCH_SIZE = 250;

/**
 * Page size used when the client sends none.
 */
const DEFAULT_SEARCH_SIZE = 20;

/**
 * Largest `from` offset the search accepts.
 */
const MAX_SEARCH_FROM = 1000;

/**
 * The `size` query parameter: a positive integer, 20 when absent.
 */
const SearchSize = Schema.UndefinedOr(QueryInteger.check(Schema.isGreaterThanOrEqualTo(1)));

/**
 * The `from` query parameter: an integer from 0 to 1000, 0 when absent.
 */
const SearchFrom = Schema.UndefinedOr(
  QueryInteger.check(Schema.isBetween({ minimum: 0, maximum: MAX_SEARCH_FROM })),
);

/**
 * Raised when the `size` or `from` query parameter is not acceptable.
 */
class SearchQueryInvalid extends Schema.TaggedError<SearchQueryInvalid>()('SearchQueryInvalid', {
  /**
   * What is wrong, shown to the client.
   */
  reason: Schema.String,
}) {}

/**
 * Handles npm search after resolving which private packages the caller can read.
 */
const handleSearch = Effect.fn('handleSearch')(function* (
  text: string,
  rawSize: string | undefined,
  rawFrom: string | undefined,
) {
  return yield* parseSearchQuery(text, rawSize, rawFrom).pipe(
    Effect.flatMap(searchVisiblePackages),
    Effect.catchTag('SearchQueryInvalid', (invalid) =>
      Effect.succeed(
        searchErrorResponse(400, 'search_invalid', invalid.reason, 'E_SEARCH_INVALID'),
      ),
    ),
  );
});

/**
 * Searches the index for the parsed query and answers with the packages the caller may read.
 */
const searchVisiblePackages = Effect.fnUntraced(function* (parsed: {
  text: string;
  size: number;
  from: number;
}) {
  const token = yield* authenticateIncomingRequest;
  if (parsed.text.length > MAX_SEARCH_TEXT_LENGTH) {
    return searchQueryLimitResponse('query text is too long', 'ERR_TEXT_TOO_LONG');
  }

  const search = yield* Search;
  const candidates = yield* search.search({
    text: parsed.text,
    size: parsed.size,
    from: parsed.from,
    visibility: yield* readableVisibilityFilter(token),
  });
  return jsonResponse(
    {
      objects: candidates.objects.map(toPublicSearchResult),
      total: candidates.total,
      time: candidates.time,
    },
    { headers: noStoreCacheHeaders() },
  );
});

/**
 * Builds the documented search parameter error shape.
 */
function searchQueryLimitResponse(error: string, code: string): Response {
  return new Response(JSON.stringify({ error, code }), {
    status: 400,
    headers: noStoreCacheHeaders({
      'Content-Type': 'application/json',
    }),
  });
}

/**
 * Parses the search query parameters. `size` is checked first, and larger pages than npm's 250 are
 * clamped instead of refused.
 */
const parseSearchQuery = Effect.fnUntraced(function* (
  text: string,
  rawSize: string | undefined,
  rawFrom: string | undefined,
) {
  const requestedSize = yield* Schema.decodeEffect(SearchSize)(rawSize).pipe(
    Effect.mapError(() => new SearchQueryInvalid({ reason: 'size must be a positive integer' })),
  );
  // npm caps search pages at 250 results and clamps larger requests.
  const size = Math.min(requestedSize ?? DEFAULT_SEARCH_SIZE, MAX_SEARCH_SIZE);
  const from = yield* Schema.decodeEffect(SearchFrom)(rawFrom).pipe(
    Effect.mapError(
      () =>
        new SearchQueryInvalid({
          reason: `from must be an integer between 0 and ${MAX_SEARCH_FROM}`,
        }),
    ),
  );
  return { text, size, from: from ?? 0 };
});

/**
 * Converts values into Public Search Result for npm search route handlers. Conversion keeps
 * internal storage names separate from npm response names.
 */
function toPublicSearchResult(result: SearchResult): Omit<SearchResult, 'visibility' | 'scope'> {
  const { visibility: _visibility, scope: _scope, ...publicResult } = result;
  return publicResult;
}

/**
 * Builds an error response for npm search route handlers. The helper keeps npm-compatible error and
 * message fields consistent.
 */
function searchErrorResponse(
  status: number,
  error: string,
  reason: string,
  code: string,
): Response {
  const response = errorResponse(status, error, reason, code);
  const headers = noStoreCacheHeaders();
  for (const [name, value] of headers) {
    response.headers.set(name, value);
  }

  return response;
}

export { handleSearch };

import { Database } from '@tarlane/db/d1';
import { Effect, Schema } from 'effect';

import type { DockerRoute } from '../../runtime/http.ts';

import { listHeaders } from '../../http/headers.ts';
import { clampPageSize } from '../../http/pagination.ts';
import { DockerRegistryError } from '../../runtime/errors.ts';
import { webRequest } from '../../runtime/request.ts';

/**
 * One row of the repository list query.
 */
type RepositoryRow = {
  /**
   * Repository name, such as `team/api`.
   */
  name: string;
};

/**
 * Encodes the repository catalog JSON response body.
 */
const encodeCatalogResponse = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      /**
       * Sorted repository names on the current catalog page.
       */
      repositories: Schema.Array(Schema.String),
    }),
  ),
);

/**
 * Matches a pagination `n` made only of decimal digits.
 */
const DIGITS_ONLY_PATTERN = /^\d+$/;

/**
 * Docker registry catalog route: `GET` and `HEAD /v2/_catalog`.
 */
export const catalogRoute: DockerRoute = (method, path) =>
  (method === 'GET' || method === 'HEAD') && path === '/v2/_catalog' ? listCatalog : null;

/**
 * Lists repositories with Docker `n`/`last` pagination, at most 1000 per page.
 */
const listCatalog = Effect.gen(function* () {
  const url = new URL((yield* webRequest).url);
  const requested = parseLimit(url.searchParams.get('n'));
  if (requested === 'invalid') {
    return yield* DockerRegistryError.create(
      400,
      'PAGINATION_NUMBER_INVALID',
      'invalid pagination number',
    );
  }

  const limit = clampPageSize(requested);

  const last = url.searchParams.get('last');
  const rows = limit === 0 ? [] : yield* queryRepositories(limit + 1, last);
  const pageRows = rows.slice(0, limit);
  const hasNext = rows.length > limit;
  const headers = listHeaders('application/json; charset=utf-8');
  if (hasNext && pageRows.at(-1) !== undefined) {
    const nextLast = encodeURIComponent(pageRows.at(-1)?.name ?? '');
    headers.set('Link', `</v2/_catalog?n=${limit}&last=${nextLast}>; rel="next"`);
  }

  return new Response(encodeCatalogResponse({ repositories: pageRows.map((row) => row.name) }), {
    status: 200,
    headers,
  });
});

/**
 * Parses `n`: absent is the page size cap, `0` is an empty page, anything but digits is invalid.
 */
function parseLimit(value: string | null): number | 'invalid' | null {
  if (value === null) {
    return null;
  }

  if (!DIGITS_ONLY_PATTERN.test(value)) {
    return 'invalid';
  }

  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : 'invalid';
}

/**
 * Query Repositories.
 */
const queryRepositories = Effect.fnUntraced(function* (limit: number, last: string | null) {
  const database = yield* Database;
  const result = yield* database.d1('dockerRepositories.list', (d1) =>
    d1
      .prepare(
        `
        SELECT name
        FROM docker_repositories
        WHERE (? IS NULL OR name > ?)
        ORDER BY name ASC
        LIMIT ?
      `,
      )
      .bind(last, last, limit)
      .all<RepositoryRow>(),
  );
  return result.results;
});

import { Database } from '@tarlane/db/d1';
import { Effect, Schema } from 'effect';

import type { DockerRoute } from '../../runtime/http.ts';

import { listHeaders } from '../../http/headers.ts';
import { clampPageSize } from '../../http/pagination.ts';
import { DockerRegistryError } from '../../runtime/errors.ts';
import { webRequest } from '../../runtime/request.ts';
import { matchTagsPath } from '../path.ts';

/**
 * One row of the tag list query.
 */
type TagRow = {
  /**
   * Tag name, such as `latest`.
   */
  tag: string;
};

/**
 * Encodes the tag list JSON response body.
 */
const encodeTagListResponse = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      /**
       * Repository name whose tags are listed.
       */
      name: Schema.String,

      /**
       * Sorted tag names on the current page.
       */
      tags: Schema.Array(Schema.String),
    }),
  ),
);

/**
 * Matches a pagination `n` made only of decimal digits.
 */
const DIGITS_ONLY_PATTERN = /^\d+$/;

/**
 * Docker registry tag list routes.
 */
export const tagRoute: DockerRoute = (method, path) => {
  const match = method === 'GET' ? matchTagsPath(path) : null;
  return match === null ? null : listTags(match.repository);
};

/**
 * Lists tags for one repository with Docker `n`/`last` pagination, at most 1000 per page.
 */
const listTags = Effect.fnUntraced(function* (repository: string) {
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
  const rows = limit === 0 ? [] : yield* queryTags(repository, limit + 1, last);
  if (rows.length === 0 && !(yield* repositoryExists(repository))) {
    return yield* DockerRegistryError.create(
      404,
      'NAME_UNKNOWN',
      'repository name not known to registry',
    );
  }

  const pageRows = rows.slice(0, limit);
  const hasNext = rows.length > limit;

  const headers = listHeaders('application/json; charset=utf-8');
  if (hasNext && pageRows.at(-1) !== undefined) {
    const nextLast = encodeURIComponent(pageRows.at(-1)?.tag ?? '');
    headers.set('Link', `</v2/${repository}/tags/list?n=${limit}&last=${nextLast}>; rel="next"`);
  }

  return new Response(
    encodeTagListResponse({
      name: repository,
      tags: pageRows.map((row) => row.tag),
    }),
    { status: 200, headers },
  );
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
 * Reports whether the repository is known to the registry.
 */
const repositoryExists = Effect.fnUntraced(function* (repository: string) {
  const database = yield* Database;
  const row = yield* database.d1('dockerTags.repositoryExists', (d1) =>
    d1
      .prepare('SELECT 1 AS present FROM docker_repositories WHERE name = ?')
      .bind(repository)
      .first(),
  );
  return row !== null;
});

/**
 * Reads one page of tags in the order the OCI distribution spec requires: lexical, "i.e.
 * case-insensitive alphanumeric order". Tags that differ only in case are ordered by their exact
 * text, so the order is total and the `last` cursor (compared the same way) never skips or repeats
 * a tag.
 */
const queryTags = Effect.fnUntraced(function* (
  repository: string,
  limit: number,
  last: string | null,
) {
  const database = yield* Database;
  const result = yield* database.d1('dockerTags.list', (d1) =>
    d1
      .prepare(
        `
        SELECT tag
        FROM docker_tags
        WHERE repository_name = ?
          AND (? IS NULL OR lower(tag) > lower(?) OR (lower(tag) = lower(?) AND tag > ?))
        ORDER BY lower(tag) ASC, tag ASC
        LIMIT ?
      `,
      )
      .bind(repository, last, last, last, last, limit)
      .all<TagRow>(),
  );
  return result.results;
});

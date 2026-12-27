import { DateTime } from 'effect';

import type { SearchPackage, SearchResult, SearchRow } from './index.ts';

import { isJsonRecord, parseJsonValue } from '../../runtime/json.ts';

/**
 * Milliseconds in one second, for converting D1's Unix-second timestamps.
 */
const MILLIS_PER_SECOND = 1000;

/**
 * Scale applied to a stored score before it is reported as a search score.
 */
const SEARCH_SCORE_SCALE = 100;

/**
 * Lowest search score reported, so every hit scores above zero.
 */
const MIN_SEARCH_SCORE = 0.01;

/**
 * Matches the trailing slashes of the public URL, which are dropped before a package path is
 * appended.
 */
const TRAILING_SLASHES_PATTERN = /\/+$/;

/**
 * Maps a D1 row to an npm search result. Storage column names stay internal, so the npm response
 * uses its own field names.
 */
export function toSearchResult(publicUrl: string, row: SearchRow): SearchResult {
  const final = Math.max(MIN_SEARCH_SCORE, row.scoreValue / SEARCH_SCORE_SCALE);
  const maintainers = parseMaintainers(row.maintainersJson);
  return {
    package: {
      name: row.packageName,
      version: row.latestVersion ?? row.version,
      description: row.description,
      keywords: parseStringArray(row.keywordsJson),
      sanitized_name: row.packageName,
      // The registry records the first publisher as the maintainer when the
      // publish document names none, so the first maintainer stands in for
      // npm's publisher field.
      publisher: maintainers[0] ?? { username: '', email: '' },
      maintainers,
      license: row.license,
      date: DateTime.formatIso(
        DateTime.makeUnsafe((row.activatedAt ?? row.createdAt) * MILLIS_PER_SECOND),
      ),
      links: searchLinks(publicUrl, row),
    },
    downloads: {
      monthly: 0,
      weekly: 0,
    },
    dependents: 0,
    updated: DateTime.formatIso(DateTime.makeUnsafe(row.updatedAt * MILLIS_PER_SECOND)),
    score: {
      final,
      detail: {
        quality: 1,
        popularity: 0,
        maintenance: 1,
      },
    },
    searchScore: final,
    flags: {
      insecure: 0,
    },
    visibility: row.visibility,
    scope: row.scope,
  };
}

/**
 * Builds the npm search links object from stored package metadata.
 */
function searchLinks(
  publicUrl: string,
  row: Pick<SearchRow, 'homepage' | 'packageName' | 'repositoryJson'>,
): SearchPackage['links'] {
  const registryUrl = publicUrl.replace(TRAILING_SLASHES_PATTERN, '');
  const links: SearchPackage['links'] = {
    npm: `${registryUrl}/${encodeURIComponent(row.packageName)}`,
  };
  if (row.homepage !== null) {
    links.homepage = row.homepage;
  }

  const repository = repositoryUrl(row.repositoryJson);
  if (repository !== undefined) {
    links.repository = repository;
  }

  return links;
}

/**
 * Extracts a repository URL from npm's loose repository metadata field.
 */
function repositoryUrl(repositoryJson: string | null): string | undefined {
  const repository = parseJsonValue(repositoryJson);
  if (typeof repository === 'string') {
    return repository;
  }

  if (isJsonRecord(repository) && typeof repository.url === 'string') {
    return repository.url;
  }

  return undefined;
}

/**
 * Parses npm maintainer values into the OpenAPI search response shape.
 */
function parseMaintainers(value: string): Array<{ username: string; email: string }> {
  const parsed = parseJsonValue(value);
  if (!Array.isArray(parsed)) {
    return [];
  }

  return parsed.flatMap((item) => {
    if (!isJsonRecord(item)) {
      return [];
    }

    return [
      {
        username: typeof item.name === 'string' ? item.name : '',
        email: typeof item.email === 'string' ? item.email : '',
      },
    ];
  });
}

/**
 * Parses a stored JSON array and keeps only its string entries. Anything that is not a JSON array
 * gives an empty list.
 */
function parseStringArray(value: string): Array<string> {
  const parsed = parseJsonValue(value);
  return Array.isArray(parsed)
    ? parsed.filter((item): item is string => typeof item === 'string')
    : [];
}

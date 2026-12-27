import type { DatabaseError } from '@tarlane/db/d1';

import { packages, searchTokens } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { tokenizeSearchText } from '@tarlane/npm';
import { reindexNpmPackage } from '@tarlane/npm/registry';
import { Clock, Context, DateTime, Effect, Layer, Schema } from 'effect';

import type { SearchVisibilityFilter } from './query.ts';

import { RegistryConfig } from '../../runtime/config.ts';
import {
  capSearchTokens,
  MAX_QUERY_BIND_PARAMETERS,
  parseSearchQualifiers,
  qualifierBindCount,
  qualifierConditions,
  searchWhereClause,
  toSearchResult,
  visibilityBindCount,
} from './query.ts';

export {
  parseSearchQualifiers,
  searchVisibilityCondition,
  type SearchVisibilityFilter,
} from './query.ts';

/**
 * Input to `Search.search`: the query text and paging from an npm search request, plus the caller's
 * visibility filter.
 */
export type SearchInput = {
  /**
   * Search text from the npm client, including any qualifiers such as `scope:acme`.
   */
  text: string;

  /**
   * Requested page size for npm-compatible search results.
   */
  size: number;

  /**
   * Offset used for npm-compatible pagination.
   */
  from: number;

  /**
   * Optional visibility filter applied before ranking and pagination. Omitting this preserves
   * internal helper behavior for unrestricted callers.
   */
  visibility?: SearchVisibilityFilter;
};

/**
 * One package object in an npm search response.
 */
export type SearchPackage = {
  /**
   * Package name as npm clients see it.
   */
  name: string;

  /**
   * Version npm clients see: the latest dist-tag target when there is one, otherwise the indexed
   * version.
   */
  version: string;

  /**
   * Human-readable description returned to npm-compatible clients.
   */
  description: string | null;

  /**
   * Package keywords used by metadata and search responses.
   */
  keywords: Array<string>;

  /**
   * Npm search sanitized name field.
   */
  sanitized_name: string;

  /**
   * Publisher identity for npm-compatible search responses.
   */
  publisher: {
    username: string;
    email: string;
  };

  /**
   * Maintainer identities for npm-compatible search responses.
   */
  maintainers: Array<{
    username: string;
    email: string;
  }>;

  /**
   * SPDX license or package-provided license value.
   */
  license: string | null;

  /**
   * ISO timestamp of the version's activation, or of its creation when it was never activated.
   */
  date: string;

  /**
   * Npm package links block.
   */
  links: {
    npm: string;
    homepage?: string;
    repository?: string;
    bugs?: string;
  };
};

/**
 * One search hit in an npm search response.
 */
export type SearchResult = {
  /**
   * Npm package object returned by search compatibility responses.
   */
  package: SearchPackage;

  /**
   * Static download counters for npm search compatibility.
   *
   * This private registry does not track npmjs popularity metrics.
   */
  downloads: {
    monthly: number;
    weekly: number;
  };

  /**
   * Static dependent count for npm search compatibility.
   *
   * This private registry does not track reverse dependency popularity.
   */
  dependents: number;

  /**
   * ISO timestamp for the latest package update.
   */
  updated: string;

  /**
   * Search score object returned in npm-compatible search results.
   */
  score: {
    final: number;
    detail: {
      quality: number;
      popularity: number;
      maintenance: number;
    };
  };

  /**
   * Flattened search score kept for npm search compatibility.
   */
  searchScore: number;

  /**
   * Npm legacy search flags.
   */
  flags: {
    insecure: number;
  };

  /**
   * Public/private visibility used for read authorization.
   */
  visibility: 'public' | 'private';

  /**
   * Npm scope portion of a scoped package name, or null for unscoped packages.
   */
  scope: string | null;
};

/**
 * The body of an npm search response.
 */
export type SearchResponse = {
  /**
   * Array of npm-compatible objects returned to the client.
   */
  objects: Array<SearchResult>;

  /**
   * Number of distinct packages that match, across all pages.
   */
  total: number;

  /**
   * ISO timestamp of when the response was built.
   */
  time: string;
};

/**
 * D1 row projection used by `searchIndexedPackages`. Only the columns that module reads are
 * selected into this shape.
 */
export type SearchRow = {
  /**
   * Canonical npm package name after route or document normalization.
   */
  packageName: string;

  /**
   * Semver package version associated with this registry row.
   */
  version: string;

  /**
   * Latest dist-tag target selected from package metadata when available.
   */
  latestVersion: string | null;

  /**
   * Human-readable description returned to npm-compatible clients.
   */
  description: string | null;

  /**
   * JSON-encoded package keywords selected from D1.
   */
  keywordsJson: string;

  /**
   * Package homepage URL selected from package metadata.
   */
  homepage: string | null;

  /**
   * JSON-encoded package repository metadata.
   */
  repositoryJson: string | null;

  /**
   * Version or package license selected from metadata.
   */
  license: string | null;

  /**
   * JSON-encoded package maintainer metadata.
   */
  maintainersJson: string;

  /**
   * Public/private visibility used for read authorization.
   */
  visibility: 'public' | 'private';

  /**
   * Npm scope portion of a scoped package name, or null for unscoped packages.
   */
  scope: string | null;

  /**
   * Unix seconds when the package row was last updated.
   */
  updatedAt: number;

  /**
   * Unix seconds when the matching version was activated, or null when it has no activation time.
   */
  activatedAt: number | null;

  /**
   * Unix seconds when the matching version row was created.
   */
  createdAt: number;

  /**
   * Aggregated score for all matching search tokens on this package version. Higher values sort
   * ahead of lower-ranked matches.
   */
  scoreValue: number;
};

/**
 * Maximum accepted search query text length.
 */
export const MAX_SEARCH_TEXT_LENGTH = 512;

/**
 * Milliseconds in one second, for converting D1's Unix-second timestamps.
 */
const MILLIS_PER_SECOND = 1000;

/**
 * Rebuilds a package's search tokens from its latest version.
 *
 * Search is per package: only the version `latest` points at (or the newest active version when
 * there is no `latest`) is indexed, so result counts, totals, and pagination are package-level.
 * Inserts run as one D1 batch.
 */
const reindexIndexedPackage = Effect.fn('Search.reindexIndexedPackage')(function* (
  packageName: string,
) {
  const database = yield* Database;
  const nowMillis = yield* Clock.currentTimeMillis;
  yield* database.query('search.reindexPackage', (db) =>
    reindexNpmPackage(db, packageName, Math.floor(nowMillis / MILLIS_PER_SECOND)),
  );
});

/**
 * Package search over the D1 search index.
 *
 * Search ranks and pages indexed packages without applying authorization; route handlers filter
 * candidates through package read authorization.
 */
export class Search extends Context.Service<
  Search,
  {
    /**
     * Searches indexed package metadata. The caller supplies the visibility filter that decides
     * which private packages are candidates.
     */
    readonly search: (input: SearchInput) => Effect.Effect<SearchResponse, DatabaseError>;

    /**
     * Rebuilds a package's search tokens from its latest version.
     */
    readonly reindex: (packageName: string) => Effect.Effect<void, DatabaseError>;
  }
>()('@tarlane/npm-registry/Search') {
  /**
   * Live layer. Captures the services the queries need, so the members have no requirements of
   * their own.
   */
  static readonly layer: Layer.Layer<Search, never, Database | RegistryConfig> = Layer.effect(
    Search,
    Effect.gen(function* () {
      const services = Context.pick(
        Database,
        RegistryConfig,
      )(yield* Effect.context<Database | RegistryConfig>());

      return Search.of({
        search: (input) => searchIndexedPackages(input).pipe(Effect.provideContext(services)),
        reindex: (packageName) =>
          reindexIndexedPackage(packageName).pipe(Effect.provideContext(services)),
      });
    }),
  );
}

/**
 * Fixed SQL bind parameters in the search rows query (`status`, optional `exactName`, `LIMIT`,
 * `OFFSET`).
 */
const FIXED_SEARCH_BINDS = 4;

/**
 * Searches indexed package metadata without applying authorization.
 *
 * Route handlers are responsible for filtering candidates through package read authorization
 * because visibility depends on the authenticated token.
 */
const searchIndexedPackages = Effect.fn('Search.searchIndexedPackages')(function* (
  input: SearchInput,
) {
  const qualifiers = parseSearchQualifiers(input.text);
  const reservedBinds =
    FIXED_SEARCH_BINDS + visibilityBindCount(input.visibility) + qualifierBindCount(qualifiers);
  const tokens = capSearchTokens(
    tokenizeSearchText(qualifiers.text),
    Math.max(0, MAX_QUERY_BIND_PARAMETERS - reservedBinds),
  );
  const filters = qualifierConditions(qualifiers);
  if ((tokens.length === 0 && filters.length === 0) || qualifiers.insecure) {
    return {
      objects: [],
      total: 0,
      time: DateTime.formatIso(yield* DateTime.now),
    } satisfies SearchResponse;
  }

  const database = yield* Database;
  const { publicUrl } = yield* RegistryConfig;
  const where = searchWhereClause(tokens, filters, input.visibility);
  const scoreValue = tokens.length === 0 ? sql`max(100)` : sql`sum("npm_search_tokens"."weight")`;
  const exactName = qualifiers.text.trim().toLowerCase();
  const exactBoost =
    qualifiers.boostExact && exactName.length > 0
      ? sql`case when "npm_packages"."name" = ${exactName} then 1 else 0 end DESC, `
      : sql``;
  // Only the version a package serves is searchable, so the join keeps active versions.
  const activeVersion = Sql.and(
    sql`"npm_package_versions"."package_name" = "npm_search_tokens"."package_name"`,
    sql`"npm_package_versions"."version" = "npm_search_tokens"."version"`,
    sql`"npm_package_versions"."status" = ${'active'}`,
  );
  const rowsQuery = database.query('search.query', (db) =>
    Sql.rows(
      {
        packageName: searchTokens.fields.packageName,
        version: Schema.String,
        latestVersion: packages.fields.latestVersion,
        description: packages.fields.description,
        keywordsJson: packages.fields.keywordsJson,
        homepage: packages.fields.homepage,
        repositoryJson: packages.fields.repositoryJson,
        license: packages.fields.license,
        maintainersJson: packages.fields.maintainersJson,
        visibility: packages.fields.visibility,
        scope: packages.fields.scope,
        updatedAt: packages.fields.updatedAt,
        activatedAt: Schema.NullOr(Schema.Number),
        createdAt: Schema.Number,
        scoreValue: Schema.Number,
      },
      db`SELECT "npm_search_tokens"."package_name" AS "packageName",
  max("npm_search_tokens"."version") AS "version",
  "npm_packages"."latest_version" AS "latestVersion",
  "npm_packages"."description",
  "npm_packages"."keywords_json" AS "keywordsJson",
  "npm_packages"."homepage",
  "npm_packages"."repository_json" AS "repositoryJson",
  "npm_packages"."license",
  "npm_packages"."maintainers_json" AS "maintainersJson",
  "npm_packages"."visibility",
  "npm_packages"."scope",
  "npm_packages"."updated_at" AS "updatedAt",
  max("npm_package_versions"."activated_at") AS "activatedAt",
  max("npm_package_versions"."created_at") AS "createdAt",
  ${scoreValue} AS "scoreValue"
FROM "npm_search_tokens"
INNER JOIN "npm_packages" ON "npm_packages"."name" = "npm_search_tokens"."package_name"
INNER JOIN "npm_package_versions" ON ${activeVersion}
WHERE ${where}
GROUP BY "npm_search_tokens"."package_name"
ORDER BY ${exactBoost}${scoreValue} DESC, "npm_packages"."updated_at" DESC, "npm_search_tokens"."package_name" LIMIT ${input.size} OFFSET ${input.from}`,
    ),
  );
  const countQuery = database.query('search.count', (db) =>
    Sql.first(
      { total: Schema.Number },
      db`SELECT count(distinct "npm_search_tokens"."package_name") AS "total"
FROM "npm_search_tokens"
INNER JOIN "npm_packages" ON "npm_packages"."name" = "npm_search_tokens"."package_name"
INNER JOIN "npm_package_versions" ON ${activeVersion}
WHERE ${where}`,
    ),
  );
  const [rows, totals] = yield* Effect.all([rowsQuery, countQuery], { concurrency: 2 });
  return {
    objects: rows.map((row) => toSearchResult(publicUrl, row)),
    total: totals?.total ?? 0,
    time: DateTime.formatIso(yield* DateTime.now),
  } satisfies SearchResponse;
});

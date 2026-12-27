import { Schema } from 'effect';

/**
 * A publisher or maintainer in a search result.
 */
const SearchPerson = Schema.Struct({
  /**
   * Registry username of the publisher or maintainer.
   */
  username: Schema.String,

  /**
   * Contact email address associated with the user.
   */
  email: Schema.String,
});

/**
 * Package summary inside one search result.
 */
const SearchPackage = Schema.Struct({
  /**
   * Canonical package name.
   */
  name: Schema.String,

  /**
   * Latest published version string.
   */
  version: Schema.String,

  /**
   * Short package description, or null when omitted.
   */
  description: Schema.NullOr(Schema.String),

  /**
   * Keywords indexed for the package.
   */
  keywords: Schema.Array(Schema.String),

  /**
   * HTML-safe display variant of the package name.
   */
  sanitized_name: Schema.String,

  /**
   * Account that published the latest version.
   */
  publisher: SearchPerson,

  /**
   * Maintainers listed on the package.
   */
  maintainers: Schema.Array(SearchPerson),

  /**
   * License string declared by the package, or null when omitted.
   */
  license: Schema.NullOr(Schema.String),

  /**
   * ISO timestamp when the latest version was published.
   */
  date: Schema.String,

  /**
   * Package links surfaced in npm search results.
   */
  links: Schema.Struct({
    /**
     * Project homepage URL when declared.
     */
    homepage: Schema.optionalKey(Schema.String),

    /**
     * Source repository URL when declared.
     */
    repository: Schema.optionalKey(Schema.String),

    /**
     * Issue tracker URL when declared.
     */
    bugs: Schema.optionalKey(Schema.String),

    /**
     * Registry page URL for the package.
     */
    npm: Schema.String,
  }),
}).annotate({ identifier: 'SearchPackage' });

/**
 * Score block of one search result.
 */
const SearchScore = Schema.Struct({
  /**
   * Composite relevance score between 0 and 1.
   */
  final: Schema.Finite,

  /**
   * Individual scoring components matching npm's search schema.
   */
  detail: Schema.Struct({
    /**
     * Quality subscore component.
     */
    quality: Schema.Finite,

    /**
     * Popularity subscore component.
     */
    popularity: Schema.Finite,

    /**
     * Maintenance subscore component.
     */
    maintenance: Schema.Finite,
  }),
}).annotate({ identifier: 'SearchScore' });

/**
 * One search result.
 */
const SearchObject = Schema.Struct({
  /**
   * Recent download count summaries for the package.
   */
  downloads: Schema.Struct({
    /**
     * Download count over the last month.
     */
    monthly: Schema.Finite,

    /**
     * Download count over the last week.
     */
    weekly: Schema.Finite,
  }),

  /**
   * Count of known dependent packages.
   */
  dependents: Schema.Finite,

  /**
   * ISO timestamp when the search entry was last refreshed.
   */
  updated: Schema.String,

  /**
   * Metadata summary of the matched package.
   */
  package: SearchPackage,

  /**
   * Structured quality/popularity/maintenance score block.
   */
  score: SearchScore,

  /**
   * Ranking score used to order search matches.
   */
  searchScore: Schema.Finite,

  /**
   * Status flags reported alongside the search match.
   */
  flags: Schema.Struct({
    /**
     * Non-zero when the package is flagged as insecure.
     */
    insecure: Schema.Finite,
  }),
}).annotate({ identifier: 'SearchObject' });

/**
 * Search response in npm's shape.
 */
export const SearchResponse = Schema.Struct({
  /**
   * Ranked search results for the requested page.
   */
  objects: Schema.Array(SearchObject),

  /**
   * Total number of matching readable packages.
   */
  total: Schema.Finite,

  /**
   * RFC timestamp when the search query completed.
   */
  time: Schema.String,
}).annotate({ identifier: 'SearchResponse' });

/**
 * Search failure body, which carries a code instead of the registry envelope.
 */
export const SearchError = Schema.Struct({
  /**
   * Human-readable explanation of the invalid search parameter.
   */
  error: Schema.String,

  /**
   * Machine-readable npm search error code.
   */
  code: Schema.String,
}).annotate({
  identifier: 'SearchError',
});

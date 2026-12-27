import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Tokenized search index for package discovery.
 *
 * The table denormalizes searchable text into tokens so a Worker/D1 registry can implement a simple
 * npm search endpoint without a separate search service.
 */
export const searchTokens = table(
  'npm_search_tokens',
  {
    /**
     * Normalized searchable token.
     *
     * Examples include package-name fragments, keywords, author terms, or other indexed metadata
     * extracted during publication.
     */
    token: Schema.String,

    /**
     * Package containing this search token.
     *
     * The composite foreign key keeps search entries aligned with active version metadata.
     */
    packageName: Schema.String,

    /**
     * Version from which the search token was extracted.
     *
     * Version scoping allows search ranking to prefer latest/active metadata while still tracking
     * token provenance.
     */
    version: Schema.String,

    /**
     * Integer ranking weight for the token.
     *
     * Higher values can represent stronger matches such as package name tokens compared with weaker
     * keyword or description terms.
     */
    weight: Schema.Int,

    /**
     * Unix timestamp for when the token row was indexed.
     *
     * This helps reindexing jobs identify stale or recently generated search rows.
     */
    createdAt: Schema.Int,
  },
  ['weight', 'createdAt'],
);

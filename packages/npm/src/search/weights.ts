import { tokenizeSearchText } from './tokenize.ts';

/**
 * Maximum number of tokens indexed for one package across all of its search fields.
 */
const MAX_INDEXED_TOKENS_PER_PACKAGE = 100;

/**
 * Matches the leading `@` of an npm scope, so `@scope` is indexed as `scope`.
 */
const SCOPE_PREFIX_PATTERN = /^@/;

/**
 * Ranking weight for each indexed package field. A token keeps the highest weight of the fields it
 * appears in, so a match on the package name outranks a match in the description.
 */
const SEARCH_FIELD_WEIGHTS = {
  /**
   * Package name, and its scope without the leading `@`.
   */
  packageName: 100,

  /**
   * Manifest description.
   */
  description: 20,

  /**
   * Manifest keywords, joined into one search text.
   */
  keywords: 50,

  /**
   * Manifest author.
   */
  author: 10,

  /**
   * Manifest maintainers.
   */
  maintainers: 10,
};

/**
 * Weights package identity above keywords, description, and author metadata.
 */
export function buildWeightedTokens(row: {
  packageName: string;
  scope: string | null;
  description: string;
  keywordsText: string;
  authorText: string;
  maintainersText: string;
}): Array<[string, number]> {
  const weights = new Map<string, number>();
  const unscopedName = row.packageName.split('/').at(-1) ?? row.packageName;
  const scope = row.scope?.replace(SCOPE_PREFIX_PATTERN, '') ?? '';
  addWeighted(weights, scope, SEARCH_FIELD_WEIGHTS.packageName);
  addWeighted(weights, unscopedName, SEARCH_FIELD_WEIGHTS.packageName);
  addWeighted(weights, row.description, SEARCH_FIELD_WEIGHTS.description);
  addWeighted(weights, row.keywordsText, SEARCH_FIELD_WEIGHTS.keywords);
  addWeighted(weights, row.authorText, SEARCH_FIELD_WEIGHTS.author);
  addWeighted(weights, row.maintainersText, SEARCH_FIELD_WEIGHTS.maintainers);

  return [...weights].slice(0, MAX_INDEXED_TOKENS_PER_PACKAGE);
}

/**
 * Retains the strongest field weight for each token.
 */
function addWeighted(weights: Map<string, number>, value: string, weight: number): void {
  for (const token of tokenizeSearchText(value)) {
    weights.set(token, Math.max(weights.get(token) ?? 0, weight));
  }
}

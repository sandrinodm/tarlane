/**
 * Maximum number of distinct tokens retained for a search field.
 */
const MAX_SEARCH_TOKENS = 16;

/**
 * Shortest token kept for search. Shorter tokens are dropped before the budget applies.
 */
const MIN_SEARCH_TOKEN_LENGTH = 2;

/**
 * Splits search text at every run of characters that are not lowercase ASCII letters or digits.
 */
const SEARCH_TOKEN_SEPARATOR_PATTERN = /[^a-z0-9]+/;

/**
 * Splits npm search fields into lowercase words using the registry token budget.
 */
export function tokenizeSearchText(value: string): Array<string> {
  const tokens = new Set(
    value
      .toLowerCase()
      .split(SEARCH_TOKEN_SEPARATOR_PATTERN)
      .filter((token) => token.length >= MIN_SEARCH_TOKEN_LENGTH),
  );
  return Array.from(tokens).slice(0, MAX_SEARCH_TOKENS);
}

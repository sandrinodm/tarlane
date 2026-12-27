import type { Fragment } from '@tarlane/db/sql';

import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';

export { toSearchResult } from './format.ts';

/**
 * Visibility filter applied by search callers before result paging.
 *
 * Route handlers build this from authentication state so private packages are filtered by D1
 * instead of loaded into Worker memory and filtered later.
 */
export type SearchVisibilityFilter =
  | {
      kind: 'all';
    }
  | {
      kind: 'readable';
      packageNames: ReadonlyArray<string>;
      scopes: ReadonlyArray<string>;
      includeAllPrivate: boolean;
    }
  | {
      /**
       * Public packages plus whatever the token's own `read` scopes cover, matched in SQL against
       * the token-scope table. The statement binds one parameter however many scopes the token
       * holds.
       */
      kind: 'token';
      tokenId: string;
    };

/**
 * Keyword qualifier parsed from one `keywords:` value.
 */
type KeywordQualifier = {
  /**
   * Alternatives where at least one group must match; every keyword inside a group must be present
   * (`a,b` is OR, `a+b` is AND).
   */
  anyOf: Array<Array<string>>;

  /**
   * Keywords that must be absent (`,-c`).
   */
  none: Array<string>;
};

/**
 * Structured form of a search query after qualifier extraction.
 */
export type SearchQualifiers = {
  /**
   * Remaining free text with recognized qualifiers removed.
   */
  text: string;

  /**
   * Lowercase `@scope` values; a package matches when it is in any of them.
   */
  scopes: Array<string>;

  /**
   * One entry per `keywords:` qualifier; all must match.
   */
  keywords: Array<KeywordQualifier>;

  /**
   * Lowercase author or maintainer names or emails; each must match.
   */
  people: Array<string>;

  /**
   * Whether `is:unstable` (latest major 0) was requested.
   */
  unstable: boolean;

  /**
   * Whether `not:unstable` (latest major 1 or higher) was requested.
   */
  stable: boolean;

  /**
   * Whether `is:insecure` was requested; the registry flags no package insecure.
   */
  insecure: boolean;

  /**
   * Whether an exact package name match is ranked first (`boost-exact:false` disables it).
   */
  boostExact: boolean;
};

/**
 * Shortest token that also matches as a prefix (`reac` finds `react`). Shorter tokens match only
 * exactly.
 */
const MIN_PREFIX_TOKEN_LENGTH = 3;

/**
 * Maximum total SQL bind parameters spent by search qualifiers in one query.
 */
const MAX_QUALIFIER_BINDS = 24;

/**
 * Combined SQL bind-parameter cap across search tokens, qualifiers, visibility, and paging, kept
 * strictly below D1's 100-parameter statement limit.
 */
export const MAX_QUERY_BIND_PARAMETERS = 90;

/**
 * SQL bind parameters consumed by one prefix-matched search token (exact IN + range lower/upper).
 */
const PREFIX_TOKEN_BINDS = 3;

/**
 * Splits query text on runs of whitespace.
 */
const WHITESPACE_PATTERN = /\s+/;

/**
 * Matches a leading `@` on a scope qualifier value.
 */
const LEADING_AT_PATTERN = /^@/;

/**
 * Matches the qualifiers npm search documents; anything else stays free text.
 */
const QUALIFIER_PATTERN = /^(author|maintainer|scope|keywords|is|not|boost-exact):(.+)$/i;

/**
 * Splits npm search qualifiers such as `scope:acme` and `keywords:a,b` from free text.
 *
 * Qualifiers are case-insensitive and whitespace separated. Unknown qualifiers and unsupported
 * `is:`/`not:` values stay in the free text. Values beyond the term budget are ignored.
 */
export function parseSearchQualifiers(text: string): SearchQualifiers {
  const result: SearchQualifiers = {
    text: '',
    scopes: [],
    keywords: [],
    people: [],
    unstable: false,
    stable: false,
    insecure: false,
    boostExact: true,
  };
  const free: Array<string> = [];
  const state = { budget: MAX_QUALIFIER_BINDS };
  for (const word of text.split(WHITESPACE_PATTERN).filter((item) => item.length > 0)) {
    if (!applyQualifierWord(word, result, state)) {
      free.push(word);
    }
  }

  result.text = free.join(' ');
  return result;
}

/**
 * Consumes up to `state.budget` qualifier values; every value costs one SQL bind.
 */
function takeQualifierTerms(values: Array<string>, state: { budget: number }): Array<string> {
  const taken = values.slice(0, Math.max(0, state.budget));
  state.budget -= taken.length;
  return taken;
}

/**
 * Applies a recognized search qualifier word to `result`; returns false when the word belongs in
 * free text.
 */
function applyQualifierWord(
  word: string,
  result: SearchQualifiers,
  state: { budget: number },
): boolean {
  const match = QUALIFIER_PATTERN.exec(word);
  const key = match?.[1]?.toLowerCase();
  const value = (match?.[2] ?? '').toLowerCase();
  if (key === undefined) {
    return false;
  }

  if (key === 'scope') {
    const scope = value.replace(LEADING_AT_PATTERN, '');
    if (scope.length > 0) {
      const taken = takeQualifierTerms([scope], state);
      result.scopes.push(...taken.map((item) => `@${item}`));
    }

    return true;
  }

  if (key === 'author' || key === 'maintainer') {
    result.people.push(...takeQualifierTerms([value], state));
    return true;
  }

  if (key === 'keywords') {
    const parsed = parseKeywordQualifierValue(value, state);
    if (parsed.anyOf.length > 0 || parsed.none.length > 0) {
      result.keywords.push(parsed);
    }

    return true;
  }

  return applyFlagQualifier(key, value, result);
}

/**
 * Parses one `keywords:` qualifier value into positive OR-of-AND groups and excluded terms,
 * charging each individual `+`-separated keyword and `-`-excluded term against `state.budget` and
 * dropping empty groups.
 */
function parseKeywordQualifierValue(value: string, state: { budget: number }): KeywordQualifier {
  const segments = value
    .split(',')
    .map((term) => term.trim())
    .filter((term) => term.length > 0);
  const anyOf: Array<Array<string>> = [];
  const none: Array<string> = [];
  for (const term of segments) {
    if (state.budget <= 0) {
      break;
    }

    if (term.startsWith('-')) {
      const excluded = term.slice(1).trim();
      if (excluded.length > 0) {
        state.budget -= 1;
        none.push(excluded);
      }
    } else {
      const group = takeQualifierTerms(
        term
          .split('+')
          .map((keyword) => keyword.trim())
          .filter((keyword) => keyword.length > 0),
        state,
      );
      if (group.length > 0) {
        anyOf.push(group);
      }
    }
  }

  return { anyOf, none };
}

/**
 * Counts the SQL bind parameters emitted by {@link qualifierConditions} for `qualifiers`.
 */
export function qualifierBindCount(qualifiers: SearchQualifiers): number {
  let count = qualifiers.scopes.length + qualifiers.people.length;
  for (const filter of qualifiers.keywords) {
    count += filter.none.length;
    for (const group of filter.anyOf) {
      count += group.length;
    }
  }

  return count;
}

/**
 * Counts the SQL bind parameters emitted by {@link searchVisibilityCondition}.
 */
export function visibilityBindCount(visibility: SearchVisibilityFilter | undefined): number {
  if (
    visibility === undefined ||
    visibility.kind === 'all' ||
    (visibility.kind === 'readable' && visibility.includeAllPrivate)
  ) {
    return 0;
  }

  if (visibility.kind === 'token') {
    return 2;
  }

  return (
    1 + uniqueStrings(visibility.packageNames).length + uniqueStrings(visibility.scopes).length
  );
}

/**
 * Keeps the longest prefix of `tokens` whose SQL bind parameters fit within `maxBinds`.
 */
export function capSearchTokens(tokens: ReadonlyArray<string>, maxBinds: number): Array<string> {
  const kept: Array<string> = [];
  let remaining = maxBinds;
  for (const token of tokens) {
    const cost = token.length >= MIN_PREFIX_TOKEN_LENGTH ? PREFIX_TOKEN_BINDS : 1;
    if (cost > remaining) {
      continue;
    }

    kept.push(token);
    remaining -= cost;
  }

  return kept;
}

/**
 * Applies boolean search qualifiers (`boost-exact`, `is`, `not`); returns false for unrecognized
 * values so they remain in free text.
 */
function applyFlagQualifier(key: string, value: string, result: SearchQualifiers): boolean {
  if (key === 'boost-exact' && (value === 'true' || value === 'false')) {
    result.boostExact = value === 'true';
    return true;
  }

  if ((key === 'is' || key === 'not') && value === 'unstable') {
    if (key === 'is') {
      result.unstable = true;
    } else {
      result.stable = true;
    }

    return true;
  }

  if ((key === 'is' || key === 'not') && value === 'insecure') {
    result.insecure ||= key === 'is';
    return true;
  }

  return false;
}

/**
 * Builds the D1 predicates for parsed qualifiers.
 */
export function qualifierConditions(qualifiers: SearchQualifiers): Array<Fragment> {
  const conditions: Array<Fragment> = [];
  const keywordsJson = sql`case when json_valid("npm_packages"."keywords_json") then "npm_packages"."keywords_json" else '[]' end`;
  /**
   * Matches packages whose keywords include the given keyword, case-insensitively.
   */
  const hasKeyword = (keyword: string) =>
    sql`exists (select 1 from json_each(${keywordsJson}) where lower(json_each.value) = ${keyword})`;

  if (qualifiers.scopes.length > 0) {
    conditions.push(sql`"npm_packages"."scope" IN ${Sql.list(qualifiers.scopes)}`);
  }

  for (const filter of qualifiers.keywords) {
    if (filter.anyOf.length > 0) {
      conditions.push(Sql.or(...filter.anyOf.map((group) => Sql.and(...group.map(hasKeyword)))));
    }

    for (const keyword of filter.none) {
      conditions.push(sql`not ${hasKeyword(keyword)}`);
    }
  }

  const maintainersJson = sql`case when json_valid("npm_packages"."maintainers_json") then "npm_packages"."maintainers_json" else '[]' end`;
  const authorJson = sql`case when json_valid("npm_packages"."author_json") and json_type("npm_packages"."author_json") = 'object' then "npm_packages"."author_json" else '{}' end`;
  for (const person of qualifiers.people) {
    // The subquery binds the value once for its four comparisons, so a person costs one bind.
    conditions.push(
      sql`exists (select 1 from (select ${person} as "term") as "person" where exists (select 1 from json_each(${maintainersJson}) where json_each.type = 'object' and (lower(json_extract(json_each.value, '$.name')) = "person"."term" or lower(json_extract(json_each.value, '$.email')) = "person"."term")) or lower(json_extract(${authorJson}, '$.name')) = "person"."term" or lower(json_extract(${authorJson}, '$.email')) = "person"."term")`,
    );
  }

  const major = sql`cast(substr("npm_package_versions"."version", 1, instr("npm_package_versions"."version" || '.', '.') - 1) as integer)`;
  if (qualifiers.unstable) {
    conditions.push(sql`${major} = 0`);
  }

  if (qualifiers.stable) {
    conditions.push(sql`${major} >= 1`);
  }

  return conditions;
}

/**
 * Builds the D1 predicate for token matching, qualifiers, and caller-specific visibility.
 */
export function searchWhereClause(
  tokens: Array<string>,
  filters: Array<Fragment>,
  visibility: SearchVisibilityFilter | undefined,
): Fragment {
  const visibilityCondition = searchVisibilityCondition(visibility);
  const tokenCondition =
    tokens.length === 0
      ? undefined
      : Sql.or(
          sql`"npm_search_tokens"."token" IN ${Sql.list(tokens)}`,
          ...tokens.flatMap((token) =>
            token.length >= MIN_PREFIX_TOKEN_LENGTH
              ? [
                  Sql.and(
                    sql`"npm_search_tokens"."token" > ${token}`,
                    sql`"npm_search_tokens"."token" < ${`${token}\uffff`}`,
                  ),
                ]
              : [],
          ),
        );
  return Sql.and(tokenCondition, visibilityCondition, ...filters);
}

/**
 * Converts a route-level visibility grant model into a SQL predicate. Returns undefined when the
 * caller may see every package, so the search applies no visibility condition.
 */
export function searchVisibilityCondition(
  visibility: SearchVisibilityFilter | undefined,
): Fragment | undefined {
  const seesEveryPackage =
    visibility === undefined ||
    visibility.kind === 'all' ||
    (visibility.kind === 'readable' && visibility.includeAllPrivate);
  if (seesEveryPackage) {
    return undefined;
  }

  if (visibility.kind === 'token') {
    const publicOrToken = Sql.or(
      sql`"npm_packages"."visibility" = ${'public'}`,
      sql`exists (select 1 from "npm_token_scopes" where "npm_token_scopes"."token_id" = ${visibility.tokenId} and "npm_token_scopes"."action" = 'read' and (("npm_token_scopes"."entity" = 'package' and ("npm_token_scopes"."target" = '*' or "npm_token_scopes"."target" = "npm_packages"."name")) or ("npm_token_scopes"."entity" = 'scope' and "npm_token_scopes"."target" = "npm_packages"."scope")))`,
    );
    return publicOrToken;
  }

  const packageNames = uniqueStrings(visibility.packageNames);
  const scopes = uniqueStrings(visibility.scopes);
  const conditions: Array<Fragment> = [sql`"npm_packages"."visibility" = ${'public'}`];
  if (packageNames.length > 0) {
    conditions.push(sql`"npm_packages"."name" IN ${Sql.list(packageNames)}`);
  }

  if (scopes.length > 0) {
    conditions.push(sql`"npm_packages"."scope" IN ${Sql.list(scopes)}`);
  }

  return Sql.or(...conditions);
}

/**
 * Normalizes string lists before they become SQL IN predicates.
 */
function uniqueStrings(values: ReadonlyArray<string>): Array<string> {
  return [...new Set(values.filter((value) => value.length > 0))];
}

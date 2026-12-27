import { tokenScopes } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { Effect } from 'effect';

import type { SearchVisibilityFilter } from '../packages/search/index.ts';
import type { AuthToken } from './tokens.ts';

/**
 * Builds the package visibility filter for a caller: public packages plus the private packages and
 * scopes its token can read. Admin tokens, and tokens with a `package:*` read grant, see all
 * (including purged packages in `/_changes`, which have no row left to match a grant against).
 *
 * Other tokens' scopes are not loaded: the query matches them in SQL by token id, so a token with
 * hundreds of scopes still binds one parameter (D1 allows 100 per statement). The wildcard check is
 * one bounded `limit 1` lookup.
 */
export const readableVisibilityFilter = Effect.fnUntraced(function* (token: AuthToken | null) {
  if (token === null || token.canRead !== 1) {
    return {
      kind: 'readable',
      packageNames: [],
      scopes: [],
      includeAllPrivate: false,
    } satisfies SearchVisibilityFilter;
  }

  if (token.kind === 'admin') {
    return { kind: 'all' } satisfies SearchVisibilityFilter;
  }

  const database = yield* Database;
  const wildcard = yield* database.query('tokenScopes.readWildcard', (db) =>
    Sql.first(
      { tokenId: tokenScopes.fields.tokenId },
      db`SELECT "npm_token_scopes"."token_id" AS "tokenId"
FROM "npm_token_scopes"
WHERE (("npm_token_scopes"."token_id" = ${token.id}) AND ("npm_token_scopes"."action" = ${'read'}) AND ("npm_token_scopes"."entity" = ${'package'}) AND ("npm_token_scopes"."target" = ${'*'})) LIMIT ${1}`,
    ),
  );
  if (wildcard !== undefined) {
    return { kind: 'all' } satisfies SearchVisibilityFilter;
  }

  return {
    kind: 'token',
    tokenId: token.id,
  } satisfies SearchVisibilityFilter;
});

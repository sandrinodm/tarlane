import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { ResponseHeaders } from '@/server/runtime/request.server.ts';
import { nowSeconds } from '@/server/utils.server.ts';
import { tokenScopes, tokens, userIdentities, userSessions, users } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { Effect } from 'effect';

import type {
  User,
  UserIdentity,
  UserManagementSnapshot,
  UserSession,
  UserToken,
} from './model.ts';

import { isSessionActive, latestSessionSeenAt } from './queries.server.ts';

/**
 * Cache header for responses that carry account and session details.
 */
const PRIVATE_NO_STORE = 'private, no-store';

/**
 * Most users the management list returns.
 */
const MAX_LISTED_USERS = 100;

/**
 * Most sign-in identities the management list reads.
 */
const MAX_LISTED_IDENTITIES = 500;

/**
 * Most browser sessions the management list reads.
 */
const MAX_LISTED_SESSIONS = 500;

/**
 * Most user-owned tokens the management list reads.
 */
const MAX_LISTED_TOKENS = 500;

/**
 * How many management list queries run at the same time.
 */
const USER_MANAGEMENT_QUERY_CONCURRENCY = 4;

/**
 * Stored identity row, as the management list reads it.
 */
type IdentityRow = typeof userIdentities.Type;

/**
 * Stored browser session row, as the management list reads it.
 */
type SessionRow = typeof userSessions.Type;

/**
 * Stored registry token row, as the management list reads it.
 */
type TokenRow = typeof tokens.Type;

/**
 * One scope of a token, as the management list reads it.
 */
type TokenScopeRow = {
  /**
   * Token the scope belongs to.
   */
  readonly tokenId: string;

  /**
   * Kind of entity the scope covers, such as a package.
   */
  readonly entity: string;

  /**
   * Action the scope allows, such as read or publish.
   */
  readonly action: string;

  /**
   * Target the scope applies to; `*` for every target.
   */
  readonly target: string;
};

/**
 * Loads user-management data for the current operator.
 *
 * Guarded by the signed-in user check, which runs before the response header is set or any query
 * runs. Administrators see everyone's provider claims, provider account ids and session IPs;
 * members only their own.
 */
export const getUserManagementHandler = Effect.fn('users.getUserManagementHandler')(function* () {
  const viewer = yield* (yield* CurrentUser).required;

  /**
   * Whether the viewer may see a user's raw provider claims, provider account ids, and session IPs:
   * administrators see everyone's, members only their own.
   */
  const canSeePrivate = (userId: string) => viewer.role === 'admin' || viewer.id === userId;
  yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE);
  const now = yield* nowSeconds;
  const [userRows, identityRows, sessionRows, tokenRows] = yield* loadUserManagementRows(now);
  const grantRows = yield* loadTokenScopes(tokenRows);

  return {
    users: userRows.map((row) =>
      hydrateUser({
        row,
        identityRows,
        sessionRows,
        tokenRows,
        grantRows,
        canSee: canSeePrivate(row.id),
        now,
      }),
    ),
  } satisfies UserManagementSnapshot;
});

/**
 * Loads one user's profile, identities, sessions and tokens scoped strictly to that user so other
 * users' credentials or sessions can never crowd them out. Active sessions and unrevoked tokens
 * sort ahead of expired or revoked rows.
 */
export const getUserDetailHandler = Effect.fn('users.getUserDetailHandler')(function* (
  userId: string,
) {
  const viewer = yield* (yield* CurrentUser).required;
  yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE);
  const now = yield* nowSeconds;
  const userRow = yield* db('users.findById', (client) =>
    Sql.readFirst(
      users,
      client`SELECT *
FROM "users"
WHERE "users"."id" = ${userId}`,
    ),
  );
  if (userRow === undefined) {
    return null;
  }

  const [identityRows, sessionRows, tokenRows] = yield* Effect.all(
    [
      db('userIdentities.listForUser', (client) =>
        Sql.readRows(
          userIdentities,
          client`SELECT *
FROM "user_identities"
WHERE "user_identities"."user_id" = ${userId}
ORDER BY "user_identities"."created_at" DESC, "user_identities"."id" DESC LIMIT ${MAX_LISTED_IDENTITIES}`,
        ),
      ),
      db('userSessions.listForUser', (client) =>
        Sql.readRows(
          userSessions,
          client`SELECT *
FROM "user_sessions"
WHERE "user_sessions"."user_id" = ${userId}
ORDER BY ("user_sessions"."idle_expires_at" > ${now} AND "user_sessions"."absolute_expires_at" > ${now}) DESC, "user_sessions"."last_seen_at" DESC, "user_sessions"."id" DESC LIMIT ${MAX_LISTED_SESSIONS}`,
        ),
      ),
      db('tokens.listForUser', (client) =>
        Sql.readRows(
          tokens,
          client`SELECT *
FROM "npm_tokens"
WHERE (("npm_tokens"."owner_user_id" = ${userId}) AND ((("npm_tokens"."kind" = ${'admin'}) OR ("npm_tokens"."kind" = ${'automation'}))))
ORDER BY ("npm_tokens"."revoked_at" IS NULL) DESC, "npm_tokens"."created_at" DESC, "npm_tokens"."id" DESC LIMIT ${MAX_LISTED_TOKENS}`,
        ),
      ),
    ],
    { concurrency: 3 },
  );
  const grantRows = yield* loadTokenScopes(tokenRows);
  const canSee = viewer.role === 'admin' || viewer.id === userRow.id;
  return hydrateUser({
    row: userRow,
    identityRows,
    sessionRows,
    tokenRows,
    grantRows,
    canSee,
    now,
  });
});

/**
 * Hydrates one user row with its identities, sessions and tokens.
 */
function hydrateUser(input: {
  readonly row: typeof users.Type;
  readonly identityRows: ReadonlyArray<IdentityRow>;
  readonly sessionRows: ReadonlyArray<SessionRow>;
  readonly tokenRows: ReadonlyArray<TokenRow>;
  readonly grantRows: ReadonlyArray<TokenScopeRow>;
  readonly canSee: boolean;
  readonly now: number;
}): User {
  const { row, identityRows, sessionRows, tokenRows, grantRows, canSee, now } = input;
  const identities = identitiesOf(row.id, identityRows, canSee);
  const sessions = sessionsOf(row.id, sessionRows, canSee, now);
  const userTokens = tokensOf(row.id, tokenRows, grantRows);
  return {
    id: row.id,
    email: row.email,
    displayName: row.displayName,
    role: row.role,
    identityCount: identities.length,
    activeSessionCount: sessions.reduce(
      (count, session) => count + (session.status === 'active' ? 1 : 0),
      0,
    ),
    lastSeenAt: latestSessionSeenAt(sessions),
    identities,
    sessions,
    tokens: userTokens,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Reads the users, identities, sessions and user-owned tokens that the management list shows,
 * prioritizing active sessions and unrevoked tokens.
 */
const loadUserManagementRows = Effect.fnUntraced(function* (now: number) {
  return yield* Effect.all(
    [
      db('users.list', (client) =>
        Sql.readRows(
          users,
          client`SELECT *
FROM "users"
ORDER BY "users"."created_at" DESC, "users"."id" DESC LIMIT ${MAX_LISTED_USERS}`,
        ),
      ),
      db('userIdentities.list', (client) =>
        Sql.readRows(
          userIdentities,
          client`SELECT *
FROM "user_identities"
ORDER BY "user_identities"."created_at" DESC, "user_identities"."id" DESC LIMIT ${MAX_LISTED_IDENTITIES}`,
        ),
      ),
      db('userSessions.list', (client) =>
        Sql.readRows(
          userSessions,
          client`SELECT *
FROM "user_sessions"
ORDER BY ("user_sessions"."idle_expires_at" > ${now} AND "user_sessions"."absolute_expires_at" > ${now}) DESC, "user_sessions"."last_seen_at" DESC, "user_sessions"."id" DESC LIMIT ${MAX_LISTED_SESSIONS}`,
        ),
      ),
      db('tokens.listUserOwned', (client) =>
        Sql.readRows(
          tokens,
          client`SELECT *
FROM "npm_tokens"
WHERE (("npm_tokens"."owner_user_id" IS NOT NULL) AND ((("npm_tokens"."kind" = ${'admin'}) OR ("npm_tokens"."kind" = ${'automation'}))))
ORDER BY ("npm_tokens"."revoked_at" IS NULL) DESC, "npm_tokens"."created_at" DESC, "npm_tokens"."id" DESC LIMIT ${MAX_LISTED_TOKENS}`,
        ),
      ),
    ],
    { concurrency: USER_MANAGEMENT_QUERY_CONCURRENCY },
  );
});

/**
 * Loads the scopes of every user-owned token. The token ids are queried in chunks that fit D1's
 * parameter limit.
 */
const loadTokenScopes = Effect.fnUntraced(function* (tokenRows: ReadonlyArray<TokenRow>) {
  const ownedTokenIds = tokenRows.reduce<Array<string>>((ids, token) => {
    if (token.ownerUserId !== null) {
      ids.push(token.id);
    }

    return ids;
  }, []);
  return (yield* Effect.forEach(
    Sql.chunk(ownedTokenIds, Sql.D1_MAX_PARAMETERS),
    (tokenIds) =>
      db('tokenScopes.listForTokens', (client) =>
        Sql.rows(
          {
            tokenId: tokenScopes.fields.tokenId,
            entity: tokenScopes.fields.entity,
            action: tokenScopes.fields.action,
            target: tokenScopes.fields.target,
          },
          client`SELECT "npm_token_scopes"."token_id" AS "tokenId",
  "npm_token_scopes"."entity",
  "npm_token_scopes"."action",
  "npm_token_scopes"."target"
FROM "npm_token_scopes"
WHERE "npm_token_scopes"."token_id" IN ${Sql.list(tokenIds)}`,
        ),
      ),
    { concurrency: 1 },
  )).flat();
});

/**
 * The sign-in identities of one user. Provider subjects and claims are blanked for viewers who may
 * not see them.
 */
function identitiesOf(
  userId: string,
  identityRows: ReadonlyArray<IdentityRow>,
  canSee: boolean,
): Array<UserIdentity> {
  const items: Array<UserIdentity> = [];
  for (const identity of identityRows) {
    if (identity.userId !== userId) {
      continue;
    }

    items.push({
      id: identity.id,
      provider: identity.provider,
      providerSubject: canSee ? identity.providerSubject : '',
      email: identity.email,
      emailVerified: identity.emailVerified === 1,
      providerClaims: canSee ? identity.providerClaims : '{}',
      createdAt: identity.createdAt,
      updatedAt: identity.updatedAt,
    });
  }

  return items;
}

/**
 * The browser sessions of one user, each with its status at `now`. The IP address is hidden from
 * viewers who may not see it.
 */
function sessionsOf(
  userId: string,
  sessionRows: ReadonlyArray<SessionRow>,
  canSee: boolean,
  now: number,
): Array<UserSession> {
  const items: Array<UserSession> = [];
  for (const session of sessionRows) {
    if (session.userId !== userId) {
      continue;
    }

    items.push({
      id: session.id,
      lastIp: canSee ? session.lastIp : null,
      createdAt: session.createdAt,
      lastSeenAt: session.lastSeenAt,
      idleExpiresAt: session.idleExpiresAt,
      absoluteExpiresAt: session.absoluteExpiresAt,
      status: isSessionActive(session, now) ? 'active' : 'expired',
    });
  }

  return items;
}

/**
 * Formats scopes belonging to one token as `entity:action:target`.
 */
function tokenGrantsOf(tokenId: string, grantRows: ReadonlyArray<TokenScopeRow>): Array<string> {
  const grants: Array<string> = [];
  for (const grant of grantRows) {
    if (grant.tokenId === tokenId) {
      grants.push(`${grant.entity}:${grant.action}:${grant.target}`);
    }
  }

  return grants;
}

/**
 * The registry tokens of one user, each with its scopes written as `entity:action:target`.
 */
function tokensOf(
  userId: string,
  tokenRows: ReadonlyArray<TokenRow>,
  grantRows: ReadonlyArray<TokenScopeRow>,
): Array<UserToken> {
  const items: Array<UserToken> = [];
  for (const token of tokenRows) {
    if (token.ownerUserId !== userId) {
      continue;
    }

    items.push({
      id: token.id,
      name: token.name,
      description: token.description,
      mask: token.tokenMask,
      kind: token.kind,
      readonly: token.readonly === 1,
      revokedAt: token.revokedAt,
      expiresAt: token.expiresAt,
      lastUsedAt: token.lastUsedAt,
      grants: tokenGrantsOf(token.id, grantRows),
      createdAt: token.createdAt,
    });
  }

  return items;
}

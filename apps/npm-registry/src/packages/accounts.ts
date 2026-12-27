import { tokenScopes, tokens, users } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Predicate } from 'effect';

import type { AuthToken } from '../auth/tokens.ts';

import { isAdminToken } from '../auth/tokens.ts';
import { parseJsonArray } from '../runtime/json.ts';

/**
 * Largest token page served to one request.
 */
const MAX_TOKENS_PER_PAGE = 100;

/**
 * Milliseconds in one second, for turning a stored Unix timestamp into a `Date`.
 */
const MILLISECONDS_PER_SECOND = 1000;

/**
 * One redacted token in npm's `GET /-/npm/v1/tokens` shape.
 */
export type NpmTokenListItem = {
  /**
   * Token display name.
   */
  name: string;

  /**
   * Optional token description.
   */
  description: string | null;

  /**
   * Expiry in ISO 8601, or null for tokens that do not expire.
   */
  expiry: string | null;

  /**
   * Token identifier.
   */
  key: string;

  /**
   * Redacted token secret.
   */
  token: string;

  /**
   * Whether the token can only read.
   */
  readonly: boolean;

  /**
   * Allowed client CIDR ranges.
   */
  cidr: Array<string>;

  /**
   * Same as `cidr`, the field name older npm clients print.
   */
  cidr_whitelist: Array<string>;

  /**
   * Whether the token has been revoked; listed tokens never are.
   */
  revoked: boolean;

  /**
   * Creation time in ISO 8601.
   */
  created: string;

  /**
   * Last update time in ISO 8601.
   */
  updated: string;

  /**
   * Last use time in ISO 8601, when known.
   */
  accessed: string | null;

  /**
   * Package read and write permissions.
   */
  permissions: Array<{ name: 'package'; action: 'read' | 'write' }>;

  /**
   * Package and scope grants.
   */
  scopes: Array<{ type: string; name: string }>;
};

/**
 * Checks whether a token may read its owner's account: the owner's other tokens and personal
 * details.
 *
 * Only administrator tokens qualify: bootstrap `admin` tokens and automation tokens owned by a
 * dashboard admin. Tokens of members are typically scoped and handed to CI, so a leaked one must
 * not reveal the owner's email or their other tokens; OIDC sessions are short-lived CI credentials
 * too. Read-only tokens never qualify, since they are the ones most often shared with tooling.
 */
function canReadOwnerAccount(caller: AuthToken): boolean {
  return isAdminToken(caller) && caller.canPublish === 1;
}

/**
 * Lists the tokens visible to the caller for `npm token list`.
 *
 * Admin tokens see every active token their owner has, leaving out revoked tokens and short-lived
 * OIDC sessions. Every other token sees only itself. Secrets are only ever returned in their stored
 * redacted form.
 */
export const listOwnedTokens = Effect.fn('listOwnedTokens')(function* (
  caller: AuthToken,
  options: { page: number; perPage: number },
) {
  const database = yield* Database;
  const ownerUserId = canReadOwnerAccount(caller) ? yield* tokenOwner(caller.id) : null;
  const visible =
    ownerUserId === null
      ? sql`"npm_tokens"."id" = ${caller.id}`
      : Sql.and(
          sql`"npm_tokens"."owner_user_id" = ${ownerUserId}`,
          sql`"npm_tokens"."revoked_at" IS NULL`,
          sql`"npm_tokens"."kind" <> ${'oidc_session'}`,
        );

  const rows = yield* database.query('accounts.ownedTokens', (db) =>
    Sql.rows(
      {
        id: tokens.fields.id,
        name: tokens.fields.name,
        description: tokens.fields.description,
        tokenMask: tokens.fields.tokenMask,
        readonly: tokens.fields.readonly,
        canRead: tokens.fields.canRead,
        canPublish: tokens.fields.canPublish,
        cidrWhitelistJson: tokens.fields.cidrWhitelistJson,
        expiresAt: tokens.fields.expiresAt,
        lastUsedAt: tokens.fields.lastUsedAt,
        createdAt: tokens.fields.createdAt,
        updatedAt: tokens.fields.updatedAt,
      },
      db`SELECT "npm_tokens"."id",
  "npm_tokens"."name",
  "npm_tokens"."description",
  "npm_tokens"."token_mask" AS "tokenMask",
  "npm_tokens"."readonly",
  "npm_tokens"."can_read" AS "canRead",
  "npm_tokens"."can_publish" AS "canPublish",
  "npm_tokens"."cidr_whitelist_json" AS "cidrWhitelistJson",
  "npm_tokens"."expires_at" AS "expiresAt",
  "npm_tokens"."last_used_at" AS "lastUsedAt",
  "npm_tokens"."created_at" AS "createdAt",
  "npm_tokens"."updated_at" AS "updatedAt"
FROM "npm_tokens"
WHERE ${visible}
ORDER BY "npm_tokens"."created_at" ASC, "npm_tokens"."id" ASC`,
    ),
  );
  const perPage = Math.min(Math.max(options.perPage, 1), MAX_TOKENS_PER_PAGE);
  const page = Math.max(options.page, 0);
  const pageRows = rows.slice(page * perPage, (page + 1) * perPage);
  const grants =
    pageRows.length === 0
      ? []
      : yield* database.query('accounts.tokenScopes', (db) =>
          Sql.rows(
            {
              tokenId: tokenScopes.fields.tokenId,
              entity: tokenScopes.fields.entity,
              target: tokenScopes.fields.target,
            },
            db`SELECT "npm_token_scopes"."token_id" AS "tokenId", "npm_token_scopes"."entity", "npm_token_scopes"."target"
FROM "npm_token_scopes"
WHERE "npm_token_scopes"."token_id" IN ${Sql.list(pageRows.map((row) => row.id))}`,
          ),
        );

  const objects = pageRows.map((row): NpmTokenListItem => {
    const cidr = parseStringArray(row.cidrWhitelistJson);
    const scopes = uniqueScopes(grants.filter((grant) => grant.tokenId === row.id));
    return {
      name: row.name,
      description: row.description,
      expiry: row.expiresAt === null ? null : toIso(row.expiresAt),
      key: row.id,
      token: row.tokenMask,
      readonly: row.readonly === 1 || row.canPublish !== 1,
      cidr,
      cidr_whitelist: cidr,
      revoked: false,
      created: toIso(row.createdAt),
      updated: toIso(row.updatedAt),
      accessed: row.lastUsedAt === null ? null : toIso(row.lastUsedAt),
      permissions: [
        ...(row.canRead === 1 ? [{ name: 'package' as const, action: 'read' as const }] : []),
        ...(row.canPublish === 1 ? [{ name: 'package' as const, action: 'write' as const }] : []),
      ],
      scopes,
    };
  });
  return {
    objects,
    total: rows.length,
    page,
    perPage,
    hasNext: (page + 1) * perPage < rows.length,
  };
});

/**
 * Returns npm's `GET /-/npm/v1/user` profile for the caller.
 *
 * `name` matches `npm whoami`. For admin tokens the email and full name come from the dashboard
 * user that owns the token; other tokens get no personal details. Two-factor auth is managed by the
 * dashboard's sign-in provider, so npm reports it as not configured.
 */
export const getProfile = Effect.fn('getProfile')(function* (caller: AuthToken) {
  const database = yield* Database;
  const ownerUserId = canReadOwnerAccount(caller) ? yield* tokenOwner(caller.id) : null;
  const user =
    ownerUserId === null
      ? undefined
      : yield* database.query('accounts.profileUser', (db) =>
          Sql.first(
            {
              email: users.fields.email,
              displayName: users.fields.displayName,
              createdAt: users.fields.createdAt,
              updatedAt: users.fields.updatedAt,
            },
            db`SELECT "users"."email",
  "users"."display_name" AS "displayName",
  "users"."created_at" AS "createdAt",
  "users"."updated_at" AS "updatedAt"
FROM "users"
WHERE "users"."id" = ${ownerUserId} LIMIT ${1}`,
          ),
        );
  return {
    name: caller.name,
    email: user?.email ?? null,
    email_verified: user !== undefined,
    fullname: user?.displayName ?? null,
    tfa: false,
    created: user === undefined ? null : toIso(user.createdAt),
    updated: user === undefined ? null : toIso(user.updatedAt),
  };
});

/**
 * Loads the dashboard user that owns a token.
 */
const tokenOwner = Effect.fnUntraced(function* (tokenId: string) {
  const database = yield* Database;
  const row = yield* database.query('accounts.tokenOwner', (db) =>
    Sql.first(
      { ownerUserId: tokens.fields.ownerUserId },
      db`SELECT "npm_tokens"."owner_user_id" AS "ownerUserId"
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${tokenId} LIMIT ${1}`,
    ),
  );
  return row?.ownerUserId ?? null;
});

/**
 * Reduces scope grants to npm's `{ type, name }` list.
 */
function uniqueScopes(
  grants: Array<{ entity: string; target: string }>,
): Array<{ type: string; name: string }> {
  const seen = new Set<string>();
  const scopes: Array<{ type: string; name: string }> = [];
  for (const grant of grants) {
    const key = `${grant.entity}\u0000${grant.target}`;
    if (!seen.has(key)) {
      seen.add(key);
      scopes.push({ type: grant.entity, name: grant.target });
    }
  }

  return scopes;
}

/**
 * Parses a JSON string array column, treating malformed values as empty.
 */
function parseStringArray(value: string): Array<string> {
  return parseJsonArray(value).filter(Predicate.isString);
}

/**
 * Converts unix seconds to ISO 8601.
 */
function toIso(seconds: number): string {
  return new Date(seconds * MILLISECONDS_PER_SECOND).toISOString();
}

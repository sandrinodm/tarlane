import { Hashing } from '@tarlane/crypto';
import { hooks, tokens, users } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { parsePackageName } from '@tarlane/npm';
import { Effect, Schema } from 'effect';

import type { AuthToken } from '../../auth/tokens.ts';
import type { HookRow } from './model.ts';

import { canPerformPackageAction, canReadPackage } from '../../auth/tokens.ts';
import { RegistryError } from '../../runtime/errors.ts';
import { unixSeconds } from '../../runtime/time.ts';
import { SCOPE_NAME_PATTERN } from './contract.ts';
import { MAX_HOOK_NAME_LENGTH } from './input.ts';
import { encodeHookJson } from './payload.ts';

/**
 * Scope of a package name, or null for unscoped packages.
 */
export function packageScope(packageName: string): string | null {
  return packageName.startsWith('@') ? (packageName.split('/')[0] ?? null) : null;
}

/**
 * Loads the token that created a hook if it is still active, caching per dispatch run.
 */
export const hookToken = Effect.fnUntraced(function* (
  tokenId: string | null,
  cache: Map<string, AuthToken | null>,
) {
  if (tokenId === null) {
    return null;
  }

  const cached = cache.get(tokenId);
  if (cached !== undefined) {
    return cached;
  }

  const database = yield* Database;
  const now = yield* unixSeconds;
  const row = yield* database.query('hooks.creatingToken', (db) =>
    Sql.first(
      {
        id: tokens.fields.id,
        name: tokens.fields.name,
        kind: tokens.fields.kind,
        readonly: tokens.fields.readonly,
        canRead: tokens.fields.canRead,
        canPublish: tokens.fields.canPublish,
        cidrWhitelistJson: tokens.fields.cidrWhitelistJson,
        ownerUserId: tokens.fields.ownerUserId,
        ownerRole: Schema.NullOr(users.fields.role),
        lastUsedAt: tokens.fields.lastUsedAt,
      },
      db`SELECT "npm_tokens"."id",
  "npm_tokens"."name",
  "npm_tokens"."kind",
  "npm_tokens"."readonly",
  "npm_tokens"."can_read" AS "canRead",
  "npm_tokens"."can_publish" AS "canPublish",
  "npm_tokens"."cidr_whitelist_json" AS "cidrWhitelistJson",
  "npm_tokens"."owner_user_id" AS "ownerUserId",
  "users"."role" AS "ownerRole",
  "npm_tokens"."last_used_at" AS "lastUsedAt"
FROM "npm_tokens"
LEFT JOIN "users" ON "users"."id" = "npm_tokens"."owner_user_id"
WHERE (("npm_tokens"."id" = ${tokenId}) AND ("npm_tokens"."revoked_at" IS NULL) AND ((("npm_tokens"."expires_at" IS NULL) OR ("npm_tokens"."expires_at" > ${now}))) AND ("npm_tokens"."kind" <> ${'oidc_session'}))`,
    ),
  );
  const token: AuthToken | null = row ?? null;
  cache.set(tokenId, token);
  return token;
});

/**
 * SHA-256 over the endpoint and secret a body was signed for, compared before every retry.
 */
export const targetFingerprint = Effect.fnUntraced(function* (endpoint: string, secret: string) {
  const hashing = yield* Hashing;
  return yield* hashing.digestHex('SHA-256', encodeHookJson([endpoint, secret]));
});

/**
 * Normalizes and checks access to a hook target; returns the stored name.
 */
export const requireReadableTarget = Effect.fnUntraced(function* (
  token: AuthToken,
  type: 'package' | 'scope',
  name: string,
) {
  if (type === 'scope') {
    const scope = name.toLowerCase();
    if (
      scope.length > MAX_HOOK_NAME_LENGTH ||
      !SCOPE_NAME_PATTERN.test(scope) ||
      !(yield* canReadPackage(token, `${scope}/*`, scope))
    ) {
      return yield* RegistryError.notFound('scope not found');
    }

    return scope;
  }

  const parsed = parsePackageName(encodeURIComponent(name));
  if (parsed === null || !(yield* canReadPackage(token, parsed.name, parsed.scope))) {
    return yield* RegistryError.notFound('package not found');
  }

  return parsed.name;
});

/**
 * Loads a hook owned by the caller, hiding other users' hooks.
 */
export const requireOwnHook = Effect.fnUntraced(function* (
  token: AuthToken,
  id: string,
  manage: boolean = false,
) {
  const owner = yield* requireHookOwner(token);
  const database = yield* Database;
  const row = yield* database.query('hooks.find', (db) =>
    Sql.readFirst(
      hooks,
      db`SELECT *
FROM "npm_hooks"
WHERE (("npm_hooks"."id" = ${id}) AND ("npm_hooks"."owner_user_id" = ${owner}))`,
    ),
  );
  if (row === undefined || !(yield* canAccessHookTarget(token, row, manage))) {
    return yield* RegistryError.notFound('hook not found');
  }

  return row;
});

/**
 * Extracts the scope string checked for a hook target row.
 */
function hookTargetScope(row: HookRow): string | null {
  if (row.type === 'scope') {
    return row.name;
  }

  return packageScope(row.name);
}

/**
 * Checks the caller's current package grants before exposing hook details.
 */
export const canAccessHookTarget = Effect.fnUntraced(function* (
  token: AuthToken,
  row: HookRow,
  manage: boolean,
) {
  const scope = hookTargetScope(row);
  const name = row.type === 'scope' ? `${row.name}/*` : row.name;
  if (!(yield* canReadPackage(token, name, scope))) {
    return false;
  }

  return !manage || (yield* canPerformPackageAction(token, name, scope, 'manage'));
});

/**
 * Hooks belong to the dashboard user behind the token; trusted publishing sessions and read-only or
 * non-publishing tokens cannot manage or inspect hooks.
 */
export function requireHookOwner(token: AuthToken): Effect.Effect<string, RegistryError> {
  return token.ownerUserId === null ||
    token.kind === 'oidc_session' ||
    token.readonly === 1 ||
    token.canPublish !== 1
    ? Effect.fail(RegistryError.forbidden('this token cannot manage hooks'))
    : Effect.succeed(token.ownerUserId);
}

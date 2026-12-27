import { generatePrefixedId, hookDeliveries, hooks } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Option, Schema } from 'effect';

import type { AuthToken } from '../../auth/tokens.ts';
import type { HookRow } from './model.ts';

import { RegistryError } from '../../runtime/errors.ts';
import { unixSeconds } from '../../runtime/time.ts';
import {
  canAccessHookTarget,
  requireHookOwner,
  requireOwnHook,
  requireReadableTarget,
} from './access.ts';
import {
  INVALID_ENDPOINT_REASON,
  invalidHook,
  isHttpsUrl,
  parseHookInput,
  parseHookUpdateInput,
  toNpmHook,
} from './contract.ts';
import { discardPayloads } from './payload.ts';

export { HOOK_PAYLOAD_PREFIX } from './payload.ts';
export { MAX_DELIVERY_AGE_SECONDS } from './budget.ts';
export { REDACTED_HOOK_SECRET } from './contract.ts';
export { dispatchHookDeliveries } from './dispatch.ts';

/**
 * Hooks one user may register, as npmjs limits.
 */
const MAX_HOOKS_PER_USER = 100;

/**
 * Hooks one user may register for the same package or scope.
 */
const MAX_HOOKS_PER_USER_TARGET = 5;

/**
 * Picks the 400 error message after a conditional hook insert refused to write a row.
 */
function hookLimitError(forUserTotal: number, forUserTargetTotal: number): RegistryError {
  if (forUserTotal >= MAX_HOOKS_PER_USER) {
    return invalidHook(`a user can register at most ${MAX_HOOKS_PER_USER} hooks`);
  }

  if (forUserTargetTotal >= MAX_HOOKS_PER_USER_TARGET) {
    return invalidHook(
      `a user can register at most ${MAX_HOOKS_PER_USER_TARGET} hooks per package or scope`,
    );
  }

  return invalidHook('hook limit reached; try again');
}

/**
 * Registers a hook for a package or a scope, as `npm hook add` does.
 *
 * `npm hook add @scope` targets every package in the scope; owner hooks (`~user`) are not supported
 * because package access is token based here.
 */
export const createHook = Effect.fn('createHook')(function* (token: AuthToken, body: unknown) {
  const owner = yield* requireHookOwner(token);
  const parsed = parseHookInput(body);
  if (Option.isNone(parsed)) {
    return yield* invalidHook('hook needs type, name, endpoint, and secret');
  }

  const input = parsed.value;
  if (input.type === 'owner') {
    return yield* invalidHook('owner hooks are not supported; hook a package or a scope instead');
  }

  if (!isHttpsUrl(input.endpoint)) {
    return yield* invalidHook(INVALID_ENDPOINT_REASON);
  }

  const targetType = input.type;
  const target = yield* requireReadableTarget(token, targetType, input.name);
  const database = yield* Database;
  const now = yield* unixSeconds;
  const row = {
    id: generatePrefixedId('hook'),
    type: input.type,
    name: target,
    endpoint: input.endpoint,
    secret: input.secret,
    ownerUserId: owner,
    createdByTokenId: token.id,
    lastDeliveryAt: null,
    lastResponseCode: null,
    lastDeliverySeq: null,
    deliveredSeq: 0,
    createdAt: now,
    updatedAt: now,
  } satisfies HookRow;
  // The caps are checked inside the INSERT itself so concurrent requests
  // cannot slip past them, and a new hook starts at the newest change so it
  // never replays history.
  const inserted = yield* database.query('hooks.insert', (db) =>
    Sql.rows(
      { id: hooks.fields.id },
      db`
      INSERT INTO npm_hooks (
        id, type, name, endpoint, secret, owner_user_id, created_by_token_id,
        last_delivery_at, last_response_code, delivered_seq, created_at, updated_at
      )
      SELECT
        ${row.id}, ${row.type}, ${row.name}, ${row.endpoint}, ${row.secret}, ${owner}, ${token.id},
        NULL, NULL, (SELECT coalesce(max(seq), 0) FROM npm_package_changes), ${now}, ${now}
      WHERE (SELECT count(*) FROM npm_hooks WHERE owner_user_id = ${owner}) < ${MAX_HOOKS_PER_USER}
        AND (
          SELECT count(*) FROM npm_hooks
          WHERE owner_user_id = ${owner} AND type = ${row.type} AND name = ${row.name}
        ) < ${MAX_HOOKS_PER_USER_TARGET}
      RETURNING id
    `,
    ),
  );
  if (inserted.length === 0) {
    const [forUser, forUserTarget] = yield* Effect.all(
      [
        database.query('hooks.countForOwner', (db) =>
          Sql.first(
            { total: Schema.Number },
            db`SELECT count(*) AS "total"
FROM "npm_hooks"
WHERE "npm_hooks"."owner_user_id" = ${owner}`,
          ),
        ),
        database.query('hooks.countForUserTarget', (db) =>
          Sql.first(
            { total: Schema.Number },
            db`SELECT count(*) AS "total"
FROM "npm_hooks"
WHERE (("npm_hooks"."owner_user_id" = ${owner}) AND ("npm_hooks"."type" = ${targetType}) AND ("npm_hooks"."name" = ${target}))`,
          ),
        ),
      ],
      { concurrency: 1 },
    );
    return yield* hookLimitError(forUser?.total ?? 0, forUserTarget?.total ?? 0);
  }

  return toNpmHook(row, token.name);
});

/**
 * Lists the caller's hooks, optionally for one package or scope.
 */
export const listHooks = Effect.fn('listHooks')(function* (
  token: AuthToken,
  options: { name: string | null; limit: number; offset: number },
) {
  const owner = yield* requireHookOwner(token);
  const database = yield* Database;
  const where = Sql.and(
    sql`"npm_hooks"."owner_user_id" = ${owner}`,
    options.name === null ? undefined : sql`"npm_hooks"."name" = ${options.name}`,
  );
  const rows = yield* database.query('hooks.list', (db) =>
    Sql.readRows(
      hooks,
      db`SELECT *
FROM "npm_hooks"
WHERE ${where}
ORDER BY "npm_hooks"."created_at" ASC, "npm_hooks"."id" ASC`,
    ),
  );
  const visible: Array<HookRow> = [];
  for (const row of rows) {
    if (yield* canAccessHookTarget(token, row, false)) {
      visible.push(row);
    }
  }

  return {
    objects: visible
      .slice(options.offset, options.offset + options.limit)
      .map((row) => toNpmHook(row, token.name)),
    total: visible.length,
  };
});

/**
 * Loads one of the caller's hooks.
 */
export const getHook = Effect.fn('getHook')(function* (token: AuthToken, id: string) {
  return toNpmHook(yield* requireOwnHook(token, id), token.name);
});

/**
 * Changes a hook's endpoint and secret, as `npm hook update` does.
 *
 * Changing either target field cancels pending retries in the same batch. A request already claimed
 * before the change can finish.
 */
export const updateHook = Effect.fn('updateHook')(function* (
  token: AuthToken,
  id: string,
  body: unknown,
) {
  const row = yield* requireOwnHook(token, id, true);
  const parsed = parseHookUpdateInput(body);
  if (Option.isNone(parsed)) {
    return yield* invalidHook('hook update endpoint or secret is invalid');
  }

  const endpoint = parsed.value.endpoint;
  const secret =
    parsed.value.secret !== undefined && parsed.value.secret.length > 0
      ? parsed.value.secret
      : undefined;
  if (!isHttpsUrl(endpoint ?? row.endpoint)) {
    return yield* invalidHook(INVALID_ENDPOINT_REASON);
  }

  const now = yield* unixSeconds;
  const rebindsTarget = endpoint !== undefined || secret !== undefined;
  const database = yield* Database;
  const [cancelled, [updated]] = yield* database.query('hooks.update', (db) =>
    Sql.batch(db, [
      Sql.rows(
        { payloadKey: hookDeliveries.fields.payloadKey },
        db`DELETE FROM "npm_hook_deliveries"
WHERE (("npm_hook_deliveries"."hook_id" = ${row.id}) AND (EXISTS (SELECT "npm_hooks"."id"
FROM "npm_hooks"
WHERE (("npm_hooks"."id" = ${row.id}) AND (${Sql.or(endpoint === undefined ? sql`0` : sql`"npm_hooks"."endpoint" <> ${endpoint}`, secret === undefined ? sql`0` : sql`"npm_hooks"."secret" <> ${secret}`)})))))
RETURNING "payload_key" AS "payloadKey"`,
      ),
      Sql.readRows(
        hooks,
        db`UPDATE "npm_hooks" SET ${Sql.assignments({
          endpoint,
          secret,
          createdByTokenId: rebindsTarget ? token.id : undefined,
          updatedAt: now,
        })}
WHERE "npm_hooks"."id" = ${row.id}
RETURNING *`,
      ),
    ]),
  );
  if (updated === undefined) {
    return yield* RegistryError.notFound('hook not found');
  }

  yield* discardPayloads(cancelled.map((delivery) => delivery.payloadKey));
  return toNpmHook(updated, token.name);
});

/**
 * Removes one of the caller's hooks and returns it, as `npm hook rm` expects.
 */
export const deleteHook = Effect.fn('deleteHook')(function* (token: AuthToken, id: string) {
  const own = yield* requireOwnHook(token, id);
  const row = own.createdByTokenId === token.id ? own : yield* requireOwnHook(token, id, true);
  const database = yield* Database;
  const [cancelled] = yield* database.query('hooks.delete', (db) =>
    Sql.batch(db, [
      Sql.rows(
        { payloadKey: hookDeliveries.fields.payloadKey },
        db`DELETE FROM "npm_hook_deliveries"
WHERE "npm_hook_deliveries"."hook_id" = ${row.id}
RETURNING "payload_key" AS "payloadKey"`,
      ),
      db`DELETE FROM "npm_hooks"
WHERE "npm_hooks"."id" = ${row.id}`,
    ]),
  );
  yield* discardPayloads(cancelled.map((delivery) => delivery.payloadKey));
  return { ...toNpmHook(row, token.name), deleted: true };
});

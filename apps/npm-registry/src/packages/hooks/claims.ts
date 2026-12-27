import { hookDeliveries, hooks } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Schema } from 'effect';

import type { HookRow } from './model.ts';

import { unixSeconds } from '../../runtime/time.ts';
import { DELIVERY_LEASE_SECONDS } from './budget.ts';

/**
 * Deliveries one hook may have waiting for a retry. Past it, a new delivery is attempted once.
 */
export const MAX_PENDING_DELIVERIES_PER_HOOK = 100;

/**
 * Change row as loaded for hook dispatch.
 */
export type PendingChange = {
  /**
   * Change feed sequence number.
   */
  seq: number;

  /**
   * Package the change belongs to.
   */
  packageName: string;

  /**
   * Metadata revision after the change.
   */
  metadataRev: string;

  /**
   * Whether the change removed the package.
   */
  deleted: number;

  /**
   * Stored hook event name, when recorded.
   */
  changeEvent: string | null;

  /**
   * Stored npm `change` keys.
   */
  changeJson: string | null;
};

/**
 * Checks that configuration and cursor still match the prepared delivery.
 */
function currentHookClaim(hook: HookRow, position: number) {
  return Sql.and(
    sql`"npm_hooks"."id" = ${hook.id}`,
    sql`"npm_hooks"."delivered_seq" = ${position}`,
    sql`"npm_hooks"."endpoint" = ${hook.endpoint}`,
    sql`"npm_hooks"."secret" = ${hook.secret}`,
  );
}

/**
 * Moves a hook's delivery position forward when the cursor and target match.
 */
export const claimPosition = Effect.fnUntraced(function* (hook: HookRow, from: number, to: number) {
  const database = yield* Database;
  const claimed = yield* database.query('hooks.claim', (db) =>
    Sql.rows(
      { id: hooks.fields.id },
      db`UPDATE "npm_hooks" SET "delivered_seq" = ${to}
WHERE ${currentHookClaim(hook, from)}
RETURNING "id"`,
    ),
  );
  return claimed.length > 0;
});

/**
 * Atomically claims the hook cursor and queues the pending-retry row when a payload was stored.
 * `full` tells that the row was not queued because the hook already has
 * {@link MAX_PENDING_DELIVERIES_PER_HOOK} of them.
 */
export const claimAndQueueDelivery = Effect.fnUntraced(function* (options: {
  hook: HookRow;
  change: PendingChange;
  position: number;
  deliveryId: string;
  payloadKey: string | null;
  signature: string;
  fingerprint: string;
}) {
  const { hook, change, position, deliveryId, payloadKey, signature, fingerprint } = options;
  const now = yield* unixSeconds;
  const database = yield* Database;
  const match = currentHookClaim(hook, position);
  /**
   * Advances the cursor only if it and the signing configuration still match.
   */
  const claimUpdate = (db: typeof database.client) =>
    Sql.rows(
      { id: hooks.fields.id },
      db`UPDATE "npm_hooks" SET "delivered_seq" = ${change.seq}
WHERE ${match}
RETURNING "id"`,
    );
  return yield* database.query('hooks.claim', (db) =>
    payloadKey === null
      ? Effect.map(Sql.batch(db, [claimUpdate(db)]), ([claim]) => ({
          claimed: claim.length > 0,
          queued: false,
          full: false,
        }))
      : Effect.map(
          Sql.batch(db, [
            Sql.rows(
              { pending: Schema.Number, known: Schema.Number },
              db`SELECT count(*) AS "pending", coalesce(max("id" = ${deliveryId}), 0) AS "known"
FROM "npm_hook_deliveries"
WHERE "hook_id" = ${hook.id}`,
            ),
            Sql.rows(
              { id: hookDeliveries.fields.id },
              db`INSERT INTO "npm_hook_deliveries" ("id", "hook_id", "change_seq", "package_name", "payload_key", "signature", "target_fingerprint", "attempts", "next_attempt_at", "last_response_code", "created_at")
SELECT ${deliveryId},
  ${hook.id},
  ${change.seq},
  ${change.packageName},
  ${payloadKey},
  ${signature},
  ${fingerprint},
  1,
  ${now + DELIVERY_LEASE_SECONDS},
  NULL,
  ${now}
FROM "npm_hooks"
WHERE ${match}
  AND (SELECT count(*) FROM "npm_hook_deliveries" WHERE "hook_id" = ${hook.id}) < ${MAX_PENDING_DELIVERIES_PER_HOOK}
ON CONFLICT DO NOTHING
RETURNING "id"`,
            ),
            claimUpdate(db),
          ]),
          ([[waiting], inserted, claim]) => ({
            claimed: claim.length > 0,
            queued: inserted.length > 0,
            full:
              inserted.length === 0 &&
              waiting !== undefined &&
              waiting.known === 0 &&
              waiting.pending >= MAX_PENDING_DELIVERIES_PER_HOOK,
          }),
        ),
  );
});

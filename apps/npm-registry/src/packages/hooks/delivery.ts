import { hookDeliveries, hooks } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Cause, Effect, Predicate, Schema } from 'effect';

import type { DispatchState } from './budget.ts';
import type { DeliveryRow, HookRow } from './model.ts';

import { canReadPackage } from '../../auth/tokens.ts';
import { nowMillis, unixSeconds } from '../../runtime/time.ts';
import { UpstreamHttp } from '../../upstreams/http.ts';
import { hookToken, packageScope, targetFingerprint } from './access.ts';
import {
  charged,
  DELIVERY_LEASE_SECONDS,
  hasBudget,
  HOOK_DELIVERY_CONCURRENCY,
  logHookFailure,
  MAX_DELIVERY_AGE_SECONDS,
} from './budget.ts';
import { endpointOrigin } from './contract.ts';
import { discardPayloads, packageSummary, readPayload } from './payload.ts';

/**
 * Timeout for one webhook delivery.
 */
const DELIVERY_TIMEOUT_MS = 5000;

/**
 * Lowest HTTP status a receiver can answer with that counts as a server failure.
 */
const SERVER_ERROR_MIN_STATUS = 500;

/**
 * Status a receiver uses to ask for a slower pace; delivery retries it like a server failure.
 */
const HTTP_TOO_MANY_REQUESTS = 429;

/**
 * Delays before the second, third and fourth attempt of a delivery that failed with a transport
 * error, a timeout, 429 or 5xx, in seconds.
 */
const RETRY_DELAYS_SECONDS = [60, 300, 1800] as const;

/**
 * Attempts per delivery, including the first.
 */
const MAX_DELIVERY_ATTEMPTS = RETRY_DELAYS_SECONDS.length + 1;

/**
 * Due retries loaded per batch.
 */
const RETRY_BATCH = 12;

/**
 * Due retries of one owner per batch, so one owner's backlog cannot take every slot.
 */
const RETRY_BATCH_PER_OWNER = 3;

/**
 * Pending retries one run handles at most.
 */
const RETRY_RUN_LIMIT = 48;

/**
 * Part of the run in which retry batches may start.
 */
const RETRY_START_BUDGET_MS = 8000;

/**
 * One claimed delivery attempt.
 */
export type Attempt = {
  /**
   * Hook delivered to.
   */
  hookId: string;

  /**
   * Endpoint the attempt is sent to.
   */
  endpoint: string;

  /**
   * Envelope id, also the pending-retry row id.
   */
  deliveryId: string;

  /**
   * Change sequence the delivery reports.
   */
  changeSeq: number;

  /**
   * Exact signed body.
   */
  body: string;

  /**
   * `x-npm-signature` header value.
   */
  signature: string;

  /**
   * Number of this attempt, starting at 1, already claimed.
   */
  attempt: number;

  /**
   * R2 key of the stored body, or null when the delivery has no retry state.
   */
  payloadKey: string | null;
};

/**
 * Handles due retries in bounded batches while the run has retry budget left.
 */
export const retryDueDeliveries = Effect.fnUntraced(function* (state: DispatchState) {
  while (
    state.retriesHandled < RETRY_RUN_LIMIT &&
    (yield* nowMillis) - state.startedAt < RETRY_START_BUDGET_MS
  ) {
    const limit = Math.min(RETRY_BATCH, RETRY_RUN_LIMIT - state.retriesHandled);
    const due = yield* dueRetries(yield* unixSeconds, limit);
    const handled = yield* Effect.forEach(
      due,
      ({ delivery, hook }) =>
        retryDelivery(delivery, hook, state).pipe(
          // A failing row stays due and is retried in a later run; the other rows go on.
          Effect.catch((error) =>
            logHookFailure('npm.hook.retry_failed', hook.id, error).pipe(Effect.as(false)),
          ),
        ),
      { concurrency: HOOK_DELIVERY_CONCURRENCY },
    );
    const handledCount = handled.filter(Boolean).length;
    state.retriesHandled += handledCount;
    // Stop once a batch finds no due rows or handles none of them, so a run does not keep
    // reading the same rows it cannot move on.
    if (due.length === 0 || handledCount === 0) {
      return;
    }
  }
});

/**
 * POSTs one claimed attempt and records its outcome.
 */
export const sendAttempt = Effect.fnUntraced(function* (attempt: Attempt) {
  const http = yield* UpstreamHttp;
  const result = yield* http
    .fetch(
      new URL(attempt.endpoint),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'tarlane-npm-hooks',
          'x-npm-signature': attempt.signature,
        },
        body: attempt.body,
        // A 3xx is the delivery result; following it would replay the signed
        // body to whatever the receiver redirects to.
        redirect: 'manual',
      },
      DELIVERY_TIMEOUT_MS,
    )
    .pipe(
      // Only the status is recorded; release the connection instead of
      // leaving the body unread.
      Effect.flatMap((response) =>
        Effect.tryPromise({
          try: () => response.body?.cancel() ?? Promise.resolve(),
          catch: () => undefined,
        }).pipe(
          Effect.ignore,
          Effect.as({
            status: response.status,
            retryable:
              response.status === HTTP_TOO_MANY_REQUESTS ||
              response.status >= SERVER_ERROR_MIN_STATUS,
          }),
        ),
      ),
      // Status 0 records an unreachable receiver; the log keeps the reason.
      Effect.tapError((error) =>
        Effect.logWarning('npm hook delivery failed', Cause.fail(error)).pipe(
          Effect.annotateLogs({ event: 'npm.hook.delivery_failed', hookId: attempt.hookId }),
        ),
      ),
      // An SSRF refusal never becomes safe by waiting.
      Effect.orElseSucceed((error) => ({
        status: 0,
        retryable: !Predicate.isTagged(error.cause, 'UnsafeUrlError'),
      })),
    );
  const deliveredAt = yield* unixSeconds;
  const delay = RETRY_DELAYS_SECONDS[attempt.attempt - 1];
  const { status, retryable } = result;
  const retry = retryable && delay !== undefined && attempt.payloadKey !== null;
  const database = yield* Database;
  yield* database.query('hooks.recordDelivery', (db) => {
    const hookStatus = db`UPDATE "npm_hooks" SET "last_delivery_at" = ${deliveredAt}, "last_response_code" = ${status}, "last_delivery_seq" = ${attempt.changeSeq}
WHERE (("npm_hooks"."id" = ${attempt.hookId}) AND ((("npm_hooks"."last_delivery_seq" IS NULL) OR ("npm_hooks"."last_delivery_seq" <= ${attempt.changeSeq}))))`;
    const current = Sql.and(
      sql`"npm_hook_deliveries"."id" = ${attempt.deliveryId}`,
      sql`"npm_hook_deliveries"."attempts" = ${attempt.attempt}`,
    );
    if (attempt.payloadKey === null) {
      return Effect.asVoid(Sql.batch(db, [hookStatus]));
    }

    return Effect.asVoid(
      retry
        ? Sql.batch(db, [
            hookStatus,
            db`UPDATE "npm_hook_deliveries" SET "last_response_code" = ${status}, "next_attempt_at" = ${deliveredAt + delay}
WHERE ${current}`,
          ])
        : Sql.batch(db, [
            hookStatus,
            db`DELETE FROM "npm_hook_deliveries"
WHERE ${current}`,
          ]),
    );
  });
  if (attempt.payloadKey !== null && !retry) {
    yield* discardPayloads([attempt.payloadKey]);
  }

  if (retryable && !retry && attempt.payloadKey !== null) {
    yield* Effect.logWarning('npm hook delivery exhausted its attempts').pipe(
      Effect.annotateLogs({
        event: 'npm.hook.delivery_exhausted',
        hookId: attempt.hookId,
        origin: endpointOrigin(attempt.endpoint),
        reason: 'attempts',
      }),
    );
  }
});

/**
 * Loads due pending deliveries with their hooks, at most {@link RETRY_BATCH_PER_OWNER} per owner.
 */
const dueRetries = Effect.fnUntraced(function* (now: number, limit: number) {
  const database = yield* Database;
  return yield* database.query('hooks.dueRetries', (db) => {
    const ranked = sql`SELECT "npm_hook_deliveries"."id", row_number() over (partition by coalesce("npm_hooks"."owner_user_id", "npm_hooks"."id") order by "npm_hook_deliveries"."next_attempt_at", "npm_hook_deliveries"."id") AS "ownerRank"
FROM "npm_hook_deliveries"
INNER JOIN "npm_hooks" ON "npm_hooks"."id" = "npm_hook_deliveries"."hook_id"
WHERE "npm_hook_deliveries"."next_attempt_at" <= ${now}`;
    return Sql.rows(
      {
        delivery: Schema.fromJsonString(hookDeliveries),
        hook: Schema.fromJsonString(hooks),
      },
      db`WITH ranked AS (${ranked}) SELECT json_object('id', npm_hook_deliveries.id, 'hookId', npm_hook_deliveries.hook_id, 'changeSeq', npm_hook_deliveries.change_seq, 'packageName', npm_hook_deliveries.package_name, 'payloadKey', npm_hook_deliveries.payload_key, 'signature', npm_hook_deliveries.signature, 'targetFingerprint', npm_hook_deliveries.target_fingerprint, 'attempts', npm_hook_deliveries.attempts, 'nextAttemptAt', npm_hook_deliveries.next_attempt_at, 'lastResponseCode', npm_hook_deliveries.last_response_code, 'createdAt', npm_hook_deliveries.created_at) AS delivery, json_object('id', npm_hooks.id, 'type', npm_hooks.type, 'name', npm_hooks.name, 'endpoint', npm_hooks.endpoint, 'secret', npm_hooks.secret, 'ownerUserId', npm_hooks.owner_user_id, 'createdByTokenId', npm_hooks.created_by_token_id, 'lastDeliveryAt', npm_hooks.last_delivery_at, 'lastResponseCode', npm_hooks.last_response_code, 'lastDeliverySeq', npm_hooks.last_delivery_seq, 'deliveredSeq', npm_hooks.delivered_seq, 'createdAt', npm_hooks.created_at, 'updatedAt', npm_hooks.updated_at) AS hook
FROM "ranked"
INNER JOIN "npm_hook_deliveries" ON "npm_hook_deliveries"."id" = ranked.id
INNER JOIN "npm_hooks" ON "npm_hooks"."id" = "npm_hook_deliveries"."hook_id"
WHERE ranked.ownerRank <= ${RETRY_BATCH_PER_OWNER}
ORDER BY ranked.ownerRank ASC, "npm_hook_deliveries"."next_attempt_at" ASC, "npm_hook_deliveries"."id" ASC LIMIT ${limit}`,
    );
  });
});

/**
 * Retries one due delivery, or cancels it.
 */
const retryDelivery = Effect.fnUntraced(function* (
  delivery: DeliveryRow,
  hook: HookRow,
  state: DispatchState,
) {
  const owner = hook.ownerUserId ?? hook.id;
  const startedAt = yield* nowMillis;
  if (!hasBudget(state, owner, hook.id, startedAt)) {
    return false;
  }

  return yield* charged(
    { state, owner, hookId: hook.id, startedAt },
    Effect.gen(function* () {
      const now = yield* unixSeconds;
      if (
        delivery.attempts >= MAX_DELIVERY_ATTEMPTS ||
        delivery.createdAt <= now - MAX_DELIVERY_AGE_SECONDS
      ) {
        if (yield* finishDelivery(delivery)) {
          yield* Effect.logWarning('npm hook delivery gave up').pipe(
            Effect.annotateLogs({
              event: 'npm.hook.delivery_exhausted',
              hookId: hook.id,
              origin: endpointOrigin(hook.endpoint),
              reason: delivery.attempts >= MAX_DELIVERY_ATTEMPTS ? 'attempts' : 'max_age',
            }),
          );
        }

        return true;
      }

      const refusal = yield* retryRefusal(delivery, hook, state);
      const body = refusal === null ? yield* readPayload(delivery.payloadKey) : null;
      if (refusal !== null || body === null) {
        if (yield* finishDelivery(delivery)) {
          yield* Effect.logInfo('npm hook retry cancelled').pipe(
            Effect.annotateLogs({
              event: 'npm.hook.delivery_cancelled',
              hookId: hook.id,
              reason: refusal ?? 'payload_missing',
            }),
          );
        }

        return true;
      }

      const database = yield* Database;
      const [claimed] = yield* database.query('hooks.claimAttempt', (db) =>
        Sql.rows(
          { id: hookDeliveries.fields.id },
          db`UPDATE "npm_hook_deliveries" SET "attempts" = ${delivery.attempts + 1}, "next_attempt_at" = ${now + DELIVERY_LEASE_SECONDS}
WHERE (("npm_hook_deliveries"."id" = ${delivery.id}) AND ("npm_hook_deliveries"."attempts" = ${delivery.attempts}) AND ("npm_hook_deliveries"."next_attempt_at" <= ${now}) AND (EXISTS (SELECT "npm_hooks"."id"
FROM "npm_hooks"
WHERE (("npm_hooks"."id" = ${hook.id}) AND ("npm_hooks"."endpoint" = ${hook.endpoint}) AND ("npm_hooks"."secret" = ${hook.secret})))))
RETURNING "id"`,
        ),
      );
      if (claimed !== undefined) {
        yield* sendAttempt({
          hookId: hook.id,
          endpoint: hook.endpoint,
          deliveryId: delivery.id,
          changeSeq: delivery.changeSeq,
          body,
          signature: delivery.signature,
          attempt: delivery.attempts + 1,
          payloadKey: delivery.payloadKey,
        });
      }

      return true;
    }),
  );
});

/**
 * Why a pending delivery cannot be retried, or null when it can.
 */
const retryRefusal = Effect.fnUntraced(function* (
  delivery: DeliveryRow,
  hook: HookRow,
  state: DispatchState,
) {
  const token = yield* hookToken(hook.createdByTokenId, state.tokens);
  if (token === null) {
    return 'token_inactive';
  }

  const summary = yield* packageSummary(delivery.packageName);
  if (summary === null) {
    return 'package_missing';
  }

  if (
    summary.visibility !== 'public' &&
    !(yield* canReadPackage(token, delivery.packageName, packageScope(delivery.packageName)))
  ) {
    return 'access_lost';
  }

  if ((yield* targetFingerprint(hook.endpoint, hook.secret)) !== delivery.targetFingerprint) {
    return 'target_changed';
  }

  return null;
});

/**
 * Deletes a pending delivery that will not be attempted again, and its body.
 */
const finishDelivery = Effect.fnUntraced(function* (delivery: DeliveryRow) {
  const database = yield* Database;
  const removed = yield* database.query('hooks.finishDelivery', (db) =>
    Sql.rows(
      { id: hookDeliveries.fields.id },
      db`DELETE FROM "npm_hook_deliveries"
WHERE (("npm_hook_deliveries"."id" = ${delivery.id}) AND ("npm_hook_deliveries"."attempts" = ${delivery.attempts}))
RETURNING "id"`,
    ),
  );
  if (removed.length === 0) {
    return false;
  }

  yield* discardPayloads([delivery.payloadKey]);
  return true;
});

/**
 * Orders hooks round-robin across owners, most behind first within an owner.
 */
export function interleaveByOwner(pending: ReadonlyArray<HookRow>): Array<HookRow> {
  const queues = new Map<string, Array<HookRow>>();
  for (const hook of pending) {
    const key = hook.ownerUserId ?? hook.id;
    queues.set(key, [...(queues.get(key) ?? []), hook]);
  }

  const ordered: Array<HookRow> = [];
  for (let depth = 0; ordered.length < pending.length; depth += 1) {
    for (const queue of queues.values()) {
      const hook = queue[depth];
      if (hook !== undefined) {
        ordered.push(hook);
      }
    }
  }

  return ordered;
}

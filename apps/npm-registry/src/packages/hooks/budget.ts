import { Effect, Predicate } from 'effect';

import type { AuthToken } from '../../auth/tokens.ts';
import type { ChangeData } from './model.ts';

import { nowMillis } from '../../runtime/time.ts';

/**
 * Age, in seconds since the first attempt, after which a pending delivery is given up even with
 * attempts left, so an event never arrives days late.
 */
export const MAX_DELIVERY_AGE_SECONDS = 24 * 60 * 60;

/**
 * Wall-clock time after which a dispatch run starts no new delivery.
 */
export const DISPATCH_START_BUDGET_MS = 20_000;

/**
 * Delivery time one hook may use in one run.
 */
export const HOOK_RUN_BUDGET_MS = 10_000;

/**
 * Delivery time all hooks of one owner may use in one run.
 */
const OWNER_RUN_BUDGET_MS = 15_000;

/**
 * Maximum hook deliveries in flight, matching the Workers limit on simultaneous outbound
 * connections.
 */
export const HOOK_DELIVERY_CONCURRENCY = 6;

/**
 * Lease of one claimed attempt, in seconds.
 */
export const DELIVERY_LEASE_SECONDS = 60;

/**
 * Mutable bookkeeping of one dispatch run.
 */
export type DispatchState = {
  /**
   * Wall-clock start of the run.
   */
  startedAt: number;

  /**
   * Changes delivered for the first time so far.
   */
  delivered: number;

  /**
   * Successful cursor advances, including skipped changes.
   */
  advanced: number;

  /**
   * Pending retries handled so far: attempted, cancelled or given up.
   */
  retriesHandled: number;

  /**
   * Delivery time spent per hook owner, by retries and fresh deliveries.
   */
  ownerSpentMs: Map<string, number>;

  /**
   * Delivery time spent per hook, by retries and fresh deliveries.
   */
  hookSpentMs: Map<string, number>;

  /**
   * Creating tokens loaded during the run.
   */
  tokens: Map<string, AuthToken | null>;

  /**
   * Prepared delivery data of recently handled changes, shared by the hooks that watch the same
   * change.
   */
  changeData: Map<number, ChangeData | null>;
};

/**
 * Whether a hook may start another delivery or retry in this run.
 */
export function hasBudget(
  state: DispatchState,
  owner: string,
  hookId: string,
  now: number,
): boolean {
  return (
    now - state.startedAt < DISPATCH_START_BUDGET_MS &&
    (state.ownerSpentMs.get(owner) ?? 0) < OWNER_RUN_BUDGET_MS &&
    (state.hookSpentMs.get(hookId) ?? 0) < HOOK_RUN_BUDGET_MS
  );
}

/**
 * Charges the time an effect takes, from `startedAt`, to its hook and owner.
 */
export function charged<A, E, R>(
  charge: { state: DispatchState; owner: string; hookId: string; startedAt: number },
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  const { state, owner, hookId, startedAt } = charge;
  return effect.pipe(
    Effect.ensuring(
      Effect.map(nowMillis, (finished) => {
        state.ownerSpentMs.set(
          owner,
          (state.ownerSpentMs.get(owner) ?? 0) + (finished - startedAt),
        );
        state.hookSpentMs.set(
          hookId,
          (state.hookSpentMs.get(hookId) ?? 0) + (finished - startedAt),
        );
      }),
    ),
  );
}

/**
 * Logs a failure isolated to one hook. Only the error tag is logged: database errors can carry
 * bound parameters such as the endpoint.
 */
export function logHookFailure(event: string, hookId: string, error: unknown): Effect.Effect<void> {
  return Effect.logWarning('npm hook delivery work failed for one hook').pipe(
    Effect.annotateLogs({
      event,
      hookId,
      errorTag: Predicate.hasProperty(error, '_tag') ? String(error._tag) : 'unknown',
    }),
  );
}

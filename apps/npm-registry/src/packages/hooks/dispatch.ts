import { Hashing, toHex } from '@tarlane/crypto';
import { hooks, packageChanges } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { parsePackageName } from '@tarlane/npm';
import { Duration, Effect, Schema } from 'effect';

import type { DispatchState } from './budget.ts';
import type { PendingChange } from './claims.ts';
import type { ChangeData, HookRow } from './model.ts';

import { canReadPackage } from '../../auth/tokens.ts';
import { isJsonRecord } from '../../runtime/json.ts';
import { nowMillis } from '../../runtime/time.ts';
import { getPackageMetadata } from '../metadata/index.ts';
import { hookToken, packageScope, targetFingerprint } from './access.ts';
import {
  charged,
  DISPATCH_START_BUDGET_MS,
  hasBudget,
  HOOK_DELIVERY_CONCURRENCY,
  HOOK_RUN_BUDGET_MS,
  logHookFailure,
} from './budget.ts';
import { claimAndQueueDelivery, claimPosition } from './claims.ts';
import { interleaveByOwner, retryDueDeliveries, sendAttempt } from './delivery.ts';
import {
  compactHookPayload,
  discardPayloads,
  encodeHookJson,
  logRetryUnavailable,
  MAX_PAYLOAD_BYTES,
  parseChangeKeys,
  storePayload,
  utf8ByteLength,
} from './payload.ts';

/**
 * Changes one hook is delivered per dispatch round.
 */
const HOOK_BATCH = 5;

/**
 * Hooks with pending changes loaded per dispatch round.
 */
const DISPATCH_HOOK_LIMIT = 200;

/**
 * Hard wall-clock limit of one dispatch run.
 */
const DISPATCH_HARD_LIMIT_MS = 27_000;

/**
 * Version of the delivery envelope, as npm's hook payload documents.
 */
const ENVELOPE_VERSION = '1.0.0';

/**
 * Newest change data kept per run; bounds the memory held by payloads.
 */
const CHANGE_DATA_CACHE_SIZE = 16;

/**
 * Delivers hook notifications for package changes since each hook's own delivery position, and
 * retries earlier deliveries that failed.
 */
export const dispatchHookDeliveries = Effect.fn('dispatchHookDeliveries')(function* () {
  const state: DispatchState = {
    startedAt: yield* nowMillis,
    delivered: 0,
    advanced: 0,
    retriesHandled: 0,
    ownerSpentMs: new Map(),
    hookSpentMs: new Map(),
    tokens: new Map(),
    changeData: new Map(),
  };
  return yield* Effect.gen(function* () {
    yield* retryDueDeliveries(state);
    yield* dispatchRounds(state);
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(DISPATCH_HARD_LIMIT_MS),
      orElse: () =>
        Effect.logWarning(
          'npm hook dispatch hit its hard limit; unfinished hooks resume next run',
        ).pipe(
          Effect.annotateLogs({ event: 'npm.hook.dispatch_hard_limit' }),
          Effect.as(undefined),
        ),
    }),
    Effect.map(() => state.delivered),
  );
});

/**
 * Repeats dispatch rounds while hooks advance and time remains.
 */
const dispatchRounds = Effect.fnUntraced(function* (state: DispatchState) {
  const database = yield* Database;
  while ((yield* nowMillis) - state.startedAt < DISPATCH_START_BUDGET_MS) {
    const head = yield* database.query('hooks.head', (db) =>
      Sql.first(
        { seq: Schema.NullOr(Schema.Number) },
        db`SELECT max("npm_package_changes"."seq") AS "seq"
FROM "npm_package_changes"`,
      ),
    );
    const headSeq = head?.seq ?? 0;
    const pending = yield* database.query('hooks.pending', (db) =>
      Sql.readRows(
        hooks,
        // Ranked per owner, so one owner's hooks cannot fill every round.
        db`WITH ranked AS (
  SELECT "id", row_number() OVER (PARTITION BY coalesce("owner_user_id", "id") ORDER BY "delivered_seq", "id") AS "owner_rank"
  FROM "npm_hooks"
  WHERE "delivered_seq" < ${headSeq}
)
SELECT "npm_hooks".*
FROM ranked
INNER JOIN "npm_hooks" ON "npm_hooks"."id" = ranked."id"
ORDER BY ranked."owner_rank", "npm_hooks"."delivered_seq", "npm_hooks"."id" LIMIT ${DISPATCH_HOOK_LIMIT}`,
      ),
    );
    if (pending.length === 0) {
      return;
    }

    const before = state.advanced;
    // Workers allow six simultaneous outbound connections per invocation.
    yield* Effect.forEach(
      interleaveByOwner(pending),
      (hook) =>
        dispatchHook(hook, headSeq, state).pipe(
          Effect.catch((error) => logHookFailure('npm.hook.dispatch_hook_failed', hook.id, error)),
        ),
      { concurrency: HOOK_DELIVERY_CONCURRENCY, discard: true },
    );
    if (state.advanced === before) {
      return;
    }
  }
});

/**
 * Delivers the next batch of one hook's own pending changes in order, advancing its position before
 * each send.
 */
const dispatchHook = Effect.fnUntraced(function* (
  hook: HookRow,
  headSeq: number,
  state: DispatchState,
) {
  const stale = yield* dispatchHookSnapshot(hook, headSeq, state);
  if (!stale) {
    return;
  }

  const database = yield* Database;
  const fresh = yield* database.query('hooks.refresh', (db) =>
    Sql.readFirst(
      hooks,
      db`SELECT *
FROM "npm_hooks"
WHERE "npm_hooks"."id" = ${hook.id}`,
    ),
  );
  if (fresh !== undefined && fresh.deliveredSeq < headSeq) {
    yield* dispatchHookSnapshot(fresh, headSeq, state);
  }
});

/**
 * Processes a page with one hook snapshot.
 */
const dispatchHookSnapshot = Effect.fnUntraced(function* (
  hook: HookRow,
  headSeq: number,
  state: DispatchState,
) {
  const database = yield* Database;
  const owner = hook.ownerUserId ?? hook.id;
  const hookStartedAt = yield* nowMillis;
  const changes = yield* database.query('hooks.pendingChanges', (db) =>
    Sql.rows(
      {
        seq: packageChanges.fields.seq,
        packageName: packageChanges.fields.packageName,
        metadataRev: packageChanges.fields.metadataRev,
        deleted: packageChanges.fields.deleted,
        changeEvent: packageChanges.fields.changeEvent,
        changeJson: packageChanges.fields.changeJson,
      },
      db`SELECT "npm_package_changes"."seq",
  "npm_package_changes"."package_name" AS "packageName",
  "npm_package_changes"."metadata_rev" AS "metadataRev",
  "npm_package_changes"."deleted",
  "npm_package_changes"."change_event" AS "changeEvent",
  "npm_package_changes"."change_json" AS "changeJson"
FROM "npm_package_changes"
WHERE ${Sql.and(
        sql`"npm_package_changes"."seq" > ${hook.deliveredSeq}`,
        sql`"npm_package_changes"."seq" <= ${headSeq}`,
        hook.type === 'package'
          ? sql`"npm_package_changes"."package_name" = ${hook.name}`
          : Sql.and(
              sql`"npm_package_changes"."package_name" >= ${`${hook.name}/`}`,
              sql`"npm_package_changes"."package_name" < ${`${hook.name}0`}`,
            ),
      )}
ORDER BY "npm_package_changes"."seq" ASC LIMIT ${HOOK_BATCH}`,
    ),
  );

  let position = hook.deliveredSeq;
  for (const change of changes) {
    const now = yield* nowMillis;
    if (now - hookStartedAt >= HOOK_RUN_BUDGET_MS || !hasBudget(state, owner, hook.id, now)) {
      return false;
    }

    const outcome = yield* charged(
      { state, owner, hookId: hook.id, startedAt: now },
      deliverChange(hook, change, state, position),
    );
    if (outcome === 'stale') {
      return true;
    }

    position = change.seq;
    state.advanced += 1;
  }

  // Skip unrelated changes so this hook stops being selected as pending.
  if (changes.length < HOOK_BATCH && position < headSeq) {
    const claimed = yield* claimPosition(hook, position, headSeq);
    if (!claimed) {
      return true;
    }

    state.advanced += 1;
  }

  return false;
});

/**
 * Loads the data every hook delivery of a change shares, once per change and run.
 */
const changeDataFor = Effect.fnUntraced(function* (change: PendingChange, state: DispatchState) {
  const known = state.changeData.get(change.seq);
  if (known !== undefined) {
    return known;
  }

  const parsed = parsePackageName(encodeURIComponent(change.packageName));
  const metadata = yield* getPackageMetadata(
    parsed?.normalizedName ?? change.packageName.toLowerCase(),
    'full',
  );
  const loaded: ChangeData | null =
    metadata === null
      ? null
      : {
          scope: packageScope(change.packageName),
          visibility: metadata.visibility,
          payload:
            metadata.hasActiveVersions && isJsonRecord(metadata.body)
              ? compactHookPayload(metadata.body)
              : null,
        };
  state.changeData.set(change.seq, loaded);
  if (state.changeData.size > CHANGE_DATA_CACHE_SIZE) {
    const oldest = state.changeData.keys().next().value;
    if (oldest !== undefined) {
      state.changeData.delete(oldest);
    }
  }

  return loaded;
});

/**
 * Resolves the active creating token for a hook when it is still permitted to read the change.
 */
const authorizeChangeDelivery = Effect.fnUntraced(function* (
  hook: HookRow,
  change: PendingChange,
  data: ChangeData,
  state: DispatchState,
) {
  const token = yield* hookToken(hook.createdByTokenId, state.tokens);
  if (token === null) {
    return null;
  }

  if (
    data.visibility === 'public' ||
    (yield* canReadPackage(token, change.packageName, data.scope))
  ) {
    return token;
  }

  return null;
});

/**
 * Builds and signs the JSON webhook delivery body for one package change.
 */
const buildSignedDeliveryBody = Effect.fnUntraced(function* (
  hook: HookRow,
  change: PendingChange,
  ownerUsername: string,
  payload: ChangeData['payload'],
) {
  const deliveryId = `${hook.id}:${change.seq}`;
  const event = {
    id: deliveryId,
    event: change.deleted === 1 ? 'package:unpublish' : (change.changeEvent ?? 'package:change'),
    name: change.packageName,
    type: 'package',
    version: ENVELOPE_VERSION,
    hookOwner: { username: ownerUsername },
    payload,
    change: { ...parseChangeKeys(change.changeJson), seq: change.seq, rev: change.metadataRev },
    time: yield* nowMillis,
  };
  let body = encodeHookJson(event);
  if (payload !== null && utf8ByteLength(body) > MAX_PAYLOAD_BYTES) {
    body = encodeHookJson({ ...event, payload: null });
  }

  const hashing = yield* Hashing;
  const signature = `sha256=${toHex(yield* hashing.hmacSha256(hook.secret, body))}`;
  const fingerprint = yield* targetFingerprint(hook.endpoint, hook.secret);
  return { deliveryId, body, signature, fingerprint };
});

/**
 * Delivers one change to one hook if its creating token may still read it.
 */
const deliverChange = Effect.fnUntraced(function* (
  hook: HookRow,
  change: PendingChange,
  state: DispatchState,
  position: number,
) {
  const data = yield* changeDataFor(change, state);
  const token = data === null ? null : yield* authorizeChangeDelivery(hook, change, data, state);
  if (data === null || token === null) {
    return (yield* claimPosition(hook, position, change.seq)) ? 'skipped' : 'stale';
  }

  const { deliveryId, body, signature, fingerprint } = yield* buildSignedDeliveryBody(
    hook,
    change,
    token.name,
    data.payload,
  );
  const payloadKey = yield* storePayload(hook, deliveryId, body);
  const { claimed, queued, full } = yield* claimAndQueueDelivery({
    hook,
    change,
    position,
    deliveryId,
    payloadKey,
    signature,
    fingerprint,
  });
  if (payloadKey !== null && !queued) {
    yield* discardPayloads([payloadKey]);
  }

  if (!claimed) {
    return 'stale';
  }

  if (full) {
    yield* logRetryUnavailable(hook, 'too_many_pending');
  } else if (payloadKey !== null && !queued) {
    return 'skipped';
  }

  state.delivered += 1;
  yield* sendAttempt({
    hookId: hook.id,
    endpoint: hook.endpoint,
    deliveryId,
    changeSeq: change.seq,
    body,
    signature,
    attempt: 1,
    payloadKey: queued ? payloadKey : null,
  });
  return 'delivered';
});

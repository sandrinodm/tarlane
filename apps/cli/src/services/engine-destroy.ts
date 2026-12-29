import type { ConfiguredStack } from 'alchemy/Stack';
import type { Context, Scope } from 'effect';

import * as Cloudflare from '@alchemy.run/cloudflare';
import * as Alchemist from 'alchemy/Alchemist';
import * as State from 'alchemy/State';
import { Effect, Layer, Predicate } from 'effect';

import type { EvaluatedPlan } from '../policy/plan-safety.ts';
import type { ResolvedCloudflareTarget } from './auth.ts';
import type { PersistedResourceRow, PersistedStageSnapshot } from './engine-state.ts';

import { CliOperatorError, inspectErrorCause } from '../errors.ts';
import { createTarlaneStack, TARLANE_LOGICAL_IDS } from '../stack/stack.ts';
import { makeAlchemyDir } from './alchemy-dir.ts';
import { summarizeStackPlan } from './engine-plan.ts';
import { makeIsolatedAlchemistLayer, makePinnedConfigLayer } from './engine-runtime.ts';
import {
  computeStageStateFingerprint,
  extractPlannedResourceEntries,
  readStageStateFromStore,
} from './engine-state.ts';
import { tarlaneStateStore } from './state-store.ts';

/**
 * Storage a stage owns according to its saved state, including older copies that an interrupted
 * replacement left behind.
 */
export interface StageStorage {
  /**
   * UUIDs of the D1 databases.
   */
  readonly databaseIds: ReadonlyArray<string>;

  /**
   * Names of the R2 buckets.
   */
  readonly bucketNames: ReadonlyArray<string>;

  /**
   * Kinds of storage that an interrupted run saved before Cloudflare returned an identifier.
   */
  readonly unidentified: ReadonlyArray<'D1 database' | 'R2 bucket'>;
}

/**
 * Parameters for planning and deleting a whole stage.
 */
export interface PlanAndDestroyParams<R = never> {
  /**
   * Verified Cloudflare account and credentials context.
   */
  readonly target: ResolvedCloudflareTarget;

  /**
   * Stage to delete.
   */
  readonly stage: string;

  /**
   * State fingerprint from the preceding inspection. Planning fails when the state differs, so the
   * plan covers exactly the resources that are saved.
   */
  readonly expectedStateFingerprint: string;

  /**
   * Reviews the plan while the Alchemy plan scope remains open. Nothing is deleted unless it
   * returns `true`.
   */
  readonly review: (
    plan: EvaluatedPlan,
    storage: StageStorage,
  ) => Effect.Effect<boolean, CliOperatorError, R>;
}

/**
 * Result of planning and optionally deleting a stage.
 */
export interface PlanAndDestroyResult {
  /**
   * Computed deletion plan.
   */
  readonly plan: EvaluatedPlan;

  /**
   * Whether the stage was deleted.
   */
  readonly destroyed: boolean;
}

/**
 * Input passed to `Alchemist.plan` for deleting one stage.
 */
interface DestroyPlanInput<StackReq> {
  /**
   * Stack whose providers and state store are used. Its program never runs.
   */
  readonly stack: ConfiguredStack<unknown, StackReq>;

  /**
   * Operation type (always `'destroy'`).
   */
  readonly operation: 'destroy';

  /**
   * Stage to delete.
   */
  readonly stage: string;

  /**
   * Never auto-upgrade the state store during plan.
   */
  readonly updateStateStore: false;

  /**
   * Optional Alchemy profile name.
   */
  profile?: string;
}

/**
 * Reads the string value of `key` from the attributes of a saved resource.
 */
function readAttr(attr: unknown, key: string): string | undefined {
  const value = Predicate.hasProperty(attr, key) ? attr[key] : undefined;
  return Predicate.isString(value) && value.length > 0 ? value : undefined;
}

/**
 * Lists the attributes of a saved resource and of its older copies.
 */
function allAttrs(row: PersistedResourceRow): ReadonlyArray<unknown> {
  return [row.attr, ...(row.replacedAttrs ?? [])];
}

/**
 * Fails when any saved resource or the deployment record belongs to another account or stage.
 * Alchemy deletes each resource in the account saved with it, not in the selected one.
 */
export const assertStateOwnership = Effect.fnUntraced(function* (
  snapshot: PersistedStageSnapshot,
  expected: { readonly accountId: string; readonly stage: string },
): Effect.fn.Return<void, CliOperatorError> {
  const guidance = 'Select the matching Cloudflare account/profile before retrying.';
  /**
   * Whether a saved account is known and differs from the selected one.
   */
  const isForeign = (accountId: string | undefined) =>
    accountId !== undefined && accountId.toLowerCase() !== expected.accountId.toLowerCase();
  for (const row of snapshot.resources) {
    const foreign = allAttrs(row)
      .map((attr) => readAttr(attr, 'accountId'))
      .find(isForeign);
    if (foreign !== undefined) {
      return yield* new CliOperatorError({
        reason: 'account_mismatch',
        message: `Saved resource ${row.logicalId} belongs to account "${foreign}", not "${expected.accountId}". Nothing was deleted.`,
        guidance,
      });
    }
  }

  const record = Predicate.hasProperty(snapshot.output, 'tarlane')
    ? snapshot.output.tarlane
    : undefined;
  const recordAccount = readAttr(record, 'accountId');
  if (isForeign(recordAccount)) {
    return yield* new CliOperatorError({
      reason: 'account_mismatch',
      message: `The deployment record belongs to account "${recordAccount ?? ''}", not "${expected.accountId}". Nothing was deleted.`,
      guidance,
    });
  }

  const recordStage = readAttr(record, 'stage') ?? expected.stage;
  if (recordStage !== expected.stage) {
    return yield* new CliOperatorError({
      reason: 'invalid_target',
      message: `The deployment record belongs to stage "${recordStage}", not "${expected.stage}". Nothing was deleted.`,
      guidance: 'Inspect the saved state with `tarlane status` before retrying.',
    });
  }

  return undefined;
});

/**
 * Reads the D1 databases and R2 buckets a stage owns from its saved state.
 */
export function readStageStorage(snapshot: PersistedStageSnapshot): StageStorage {
  /**
   * Reads the identifier of every copy of a resource, `undefined` for one that has none saved.
   */
  const read = (logicalId: string, idKey: string) =>
    snapshot.resources
      .filter((row) => row.logicalId === logicalId)
      .flatMap(allAttrs)
      .map((attr) => readAttr(attr, idKey));
  const databases = read(TARLANE_LOGICAL_IDS.database, 'databaseId');
  const buckets = read(TARLANE_LOGICAL_IDS.bucket, 'bucketName');
  const unidentified: Array<'D1 database' | 'R2 bucket'> = [];
  if (databases.includes(undefined)) {
    unidentified.push('D1 database');
  }

  if (buckets.includes(undefined)) {
    unidentified.push('R2 bucket');
  }

  return {
    databaseIds: databases.filter((id) => id !== undefined),
    bucketNames: buckets.filter((name) => name !== undefined),
    unidentified,
  };
}

/**
 * Fails with the operator error inside a cause, or with a sanitized state error.
 */
function failWithStateError(fallback: string, prefix: string, guidance?: string) {
  return (cause: Parameters<typeof inspectErrorCause>[0]) => {
    const inspected = inspectErrorCause(cause, fallback);
    return Effect.fail(
      inspected.operator ??
        new CliOperatorError({
          reason: 'state_error',
          message: `${prefix}: ${inspected.message}.`,
          guidance,
        }),
    );
  };
}

/**
 * Error for saved state that another run changed while this one was planning or reviewing.
 */
function stateChangedError(stage: string, during: 'planning' | 'the review') {
  return new CliOperatorError({
    reason: 'safety_blocked',
    message: `Remote state for stage "${stage}" changed during ${during}. Nothing was deleted.`,
    guidance: 'Make sure no other deployment of this stage is running, then retry.',
  });
}

/**
 * Plans deleting every resource in the saved state of a stage, runs the review and deletes the
 * stage. The state must be the same before planning, before the review and before deleting: Alchemy
 * drops all saved state at the end, so a resource the plan doesn't list would keep running
 * untracked.
 */
export const planAndDestroyStack = Effect.fnUntraced(function* <R, StackReq>(
  params: PlanAndDestroyParams<R> & {
    readonly stack: DestroyPlanInput<StackReq>['stack'];
    readonly alchemistCtx: Context.Context<Alchemist.Services>;
  },
): Effect.fn.Return<PlanAndDestroyResult, CliOperatorError, R | Scope.Scope> {
  const { target, stage, stack, alchemistCtx } = params;
  const planInput: DestroyPlanInput<StackReq> = {
    stack,
    operation: 'destroy',
    stage,
    updateStateStore: false,
  };
  if (target.profileName !== undefined) {
    planInput.profile = target.profileName;
  }

  const stackPlan = yield* Alchemist.plan(planInput).pipe(
    Effect.provideContext(alchemistCtx),
    Effect.catchCause(failWithStateError('plan error', 'Planning the deletion failed')),
  );
  const store = yield* Effect.flatten(State.State).pipe(
    Effect.provideContext(stackPlan.context),
    Effect.catchCause(
      failWithStateError('failed to open stage state', 'Could not read stage state'),
    ),
  );
  const before = yield* readStageStateFromStore(store, stage);
  const stateFingerprint = computeStageStateFingerprint(before);
  if (stateFingerprint !== params.expectedStateFingerprint) {
    return yield* stateChangedError(stage, 'planning');
  }

  yield* assertStateOwnership(before, { accountId: target.accountId, stage });
  const plan: EvaluatedPlan = {
    stackName: stackPlan.stack.name,
    stage: stackPlan.stack.stage,
    summary: summarizeStackPlan(stackPlan),
    resources: extractPlannedResourceEntries(stackPlan),
    stateFingerprint,
  };
  if (!(yield* params.review(plan, readStageStorage(before)))) {
    return { plan, destroyed: false };
  }

  const latest = yield* readStageStateFromStore(store, stage);
  if (computeStageStateFingerprint(latest) !== stateFingerprint) {
    return yield* stateChangedError(stage, 'the review');
  }

  yield* Alchemist.apply(stackPlan).pipe(
    Effect.provideContext(alchemistCtx),
    Effect.catchCause(
      failWithStateError(
        'delete error',
        `Deleting stage "${stage}" failed partway`,
        'Some resources may already be gone. Fix the cause, then run the same ' +
          '`tarlane destroy` command again to delete the rest. If the R2 bucket is reported ' +
          'as not empty, remove its objects and unfinished multipart uploads first.',
      ),
    ),
  );
  return { plan, destroyed: true };
});

/**
 * Deletes a whole stage from its saved state in Cloudflare. The stack program never runs, so this
 * also works for a stage whose first install failed.
 */
export const livePlanAndDestroy = Effect.fn('DeploymentEngine.livePlanAndDestroy')(function* <R>(
  params: PlanAndDestroyParams<R>,
): Effect.fn.Return<PlanAndDestroyResult, CliOperatorError, R> {
  const { target } = params;
  const providerEnv = yield* target.getCloudflareProviderEnv;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const alchemyDir = yield* makeAlchemyDir;
      const cloudConfigLayer = makePinnedConfigLayer(providerEnv, alchemyDir);
      const stack = createTarlaneStack({
        providers: Cloudflare.providers().pipe(Layer.provide(cloudConfigLayer)),
        state: tarlaneStateStore(target.accountId).pipe(Layer.provide(cloudConfigLayer)),
        isolatedEnv: {},
      });
      const alchemistCtx = yield* Layer.build(makeIsolatedAlchemistLayer(providerEnv, alchemyDir));
      return yield* planAndDestroyStack({ ...params, stack, alchemistCtx });
    }),
  ).pipe(
    Effect.provideServiceEffect(Layer.CurrentMemoMap, Layer.makeMemoMap),
    Effect.catchCause(failWithStateError('unexpected failure', 'Deletion runtime error')),
  );
});

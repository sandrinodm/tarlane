import * as Cloudflare from '@alchemy.run/cloudflare';
import * as Alchemist from 'alchemy/Alchemist';
import * as State from 'alchemy/State';
import { Context, Effect, Layer } from 'effect';
import { HttpClient } from 'effect/http';

import type { EvaluatedPlan } from '../policy/plan-safety.ts';
import type { SuppliedSecrets } from '../policy/settings.ts';
import type { DeploymentRecord, EffectiveSettings } from '../schemas.ts';
import type { ResolvedCloudflareTarget } from './auth.ts';
import type { PlanAndDestroyParams, PlanAndDestroyResult } from './engine-destroy.ts';
import type { StageInspectionResult } from './engine-state.ts';
import type { TestDeploymentEngineOptions } from './engine-test.ts';
import type { LoadedRelease } from './release.ts';
import type { StateStoreStatus } from './state-store.ts';

import { CliOperatorError, inspectErrorCause } from '../errors.ts';
import { buildIsolatedEnvMap } from '../policy/settings.ts';
import { createTarlaneStack, TARLANE_STATE_STORE } from '../stack/stack.ts';
import { makeAlchemyDir } from './alchemy-dir.ts';
import { livePlanAndDestroy } from './engine-destroy.ts';
import { summarizeStackPlan } from './engine-plan.ts';
import { makeIsolatedAlchemistLayer, makePinnedConfigLayer } from './engine-runtime.ts';
import {
  ABSENT_STAGE_FINGERPRINT,
  classifyPersistedStageState,
  computeStageStateFingerprint,
  decodeTarlaneOutputRecord,
  extractPlannedResourceEntries,
  findPersistedRecordMismatches,
  readStageStateFromStore,
} from './engine-state.ts';
import { createTestDeploymentEngine } from './engine-test.ts';
import { assertUsableStateStore, liveReadStateStore, tarlaneStateStore } from './state-store.ts';

export { ABSENT_STAGE_FINGERPRINT, classifyPersistedStageState } from './engine-state.ts';
export type { StageInspectionResult } from './engine-state.ts';

/**
 * Result of running a scoped plan (and optional apply) against the shared Tarlane stack.
 */
export interface PlanAndApplyResult {
  /**
   * Computed plan summary and resource breakdown.
   */
  readonly plan: EvaluatedPlan;

  /**
   * Whether `apply` actually executed.
   */
  readonly applied: boolean;

  /**
   * Updated deployment record returned after a successful `apply`.
   */
  readonly record?: DeploymentRecord | undefined;
}

/**
 * Parameters for executing a scoped plan and optional apply through the shared Tarlane stack.
 */
export interface PlanAndApplyParams<R = never> {
  /**
   * Verified Cloudflare account and credentials context.
   */
  readonly target: ResolvedCloudflareTarget;

  /**
   * Deployment stage name.
   */
  readonly stage: string;

  /**
   * Verified packaged release artifacts.
   */
  readonly release: LoadedRelease;

  /**
   * Validated non-secret settings to deploy.
   */
  readonly settings: EffectiveSettings;

  /**
   * Operator-supplied redacted secrets bound during this run.
   */
  readonly suppliedSecrets: SuppliedSecrets;

  /**
   * Callback invoked while the Alchemy plan scope remains open.
   */
  readonly reviewPlan: (plan: EvaluatedPlan) => Effect.Effect<boolean, CliOperatorError, R>;
}

/**
 * Shape of the `DeploymentEngine` service.
 */
export interface DeploymentEngineShape {
  /**
   * Inspects remote stage state strictly read-only without creating or updating the state store.
   */
  readonly inspectStage: (params: {
    readonly target: ResolvedCloudflareTarget;
    readonly stage: string;
  }) => Effect.Effect<StageInspectionResult, CliOperatorError>;

  /**
   * Reads whether the account has Tarlane's state store and whether this CLI can use it.
   */
  readonly readStateStore: (params: {
    readonly target: ResolvedCloudflareTarget;
  }) => Effect.Effect<StateStoreStatus, CliOperatorError>;

  /**
   * Creates Tarlane's Cloudflare state store, or updates an outdated one, after explicit operator
   * disclosure and confirmation.
   */
  readonly bootstrapStateStore: (params: {
    readonly target: ResolvedCloudflareTarget;
  }) => Effect.Effect<void, CliOperatorError>;

  /**
   * Plans and optionally applies the shared Tarlane stack inside a single scoped stage lease.
   */
  readonly planAndApply: <R = never>(
    params: PlanAndApplyParams<R>,
  ) => Effect.Effect<PlanAndApplyResult, CliOperatorError, R>;

  /**
   * Plans and, when the review approves, deletes everything the stage owns.
   */
  readonly planAndDestroy: <R = never>(
    params: PlanAndDestroyParams<R>,
  ) => Effect.Effect<PlanAndDestroyResult, CliOperatorError, R>;
}

/**
 * Recording test controller for `DeploymentEngine`.
 */
export interface TestDeploymentEngineController {
  /**
   * Mutable map of simulated stages keyed by stage name.
   */
  readonly stages: Map<string, StageInspectionResult>;

  /**
   * Recorded applied deployments.
   */
  readonly appliedRuns: Array<{
    readonly stage: string;
    readonly releaseVersion: string;
    readonly settings: EffectiveSettings;
    readonly secretNames: ReadonlyArray<string>;
  }>;

  /**
   * Names of the stages that were destroyed.
   */
  readonly destroyedStages: Array<string>;

  /**
   * Recorded state store bootstrap account IDs.
   */
  readonly bootstrapCalls: Array<string>;

  /**
   * Test layer implementing `DeploymentEngine`.
   */
  readonly layer: Layer.Layer<DeploymentEngine>;
}

/**
 * Input passed to `Alchemist.plan` for one Tarlane deployment.
 */
interface AlchemistPlanInput {
  /**
   * Tarlane stack definition built by `createTarlaneStack`.
   */
  readonly stack: ReturnType<typeof createTarlaneStack>;

  /**
   * Operation type (always `'deploy'`).
   */
  readonly operation: 'deploy';

  /**
   * Target stage name.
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
 * Reads persisted Alchemy state for one stage directly from Tarlane's state store with isolated
 * pinned config (`CI='true'`, `updateStateStore: false`).
 */
const liveInspectStage = Effect.fn('DeploymentEngine.liveInspectStage')(function* (
  client: HttpClient.HttpClient,
  target: ResolvedCloudflareTarget,
  stage: string,
): Effect.fn.Return<StageInspectionResult, CliOperatorError> {
  const stateStore = yield* liveReadStateStore(client, target);
  if (stateStore.kind === 'absent') {
    return {
      kind: 'not_installed',
      stateStoreExists: false,
      stateFingerprint: ABSENT_STAGE_FINGERPRINT,
    } as const;
  }

  yield* assertUsableStateStore(stateStore);
  const providerEnv = yield* target.getCloudflareProviderEnv;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const stateLayer = tarlaneStateStore(target.accountId).pipe(
        Layer.provide(makeIsolatedAlchemistLayer(providerEnv, yield* makeAlchemyDir)),
      );
      const ctx = yield* Layer.build(stateLayer);
      const store = yield* Effect.flatten(State.State).pipe(Effect.provideContext(ctx));
      return classifyPersistedStageState(yield* readStageStateFromStore(store, stage));
    }),
  ).pipe(
    Effect.provideServiceEffect(Layer.CurrentMemoMap, Layer.makeMemoMap),
    Effect.catchCause((cause) => {
      const inspected = inspectErrorCause(cause, 'Failed to read remote deployment state');
      if (inspected.operator !== undefined) {
        return Effect.fail(inspected.operator);
      }

      if (/bootstrap|upgrade|requires/iu.test(inspected.message)) {
        return Effect.fail(
          new CliOperatorError({
            reason: 'state_error',
            message: `Remote Cloudflare state store requires initialization or upgrade: ${inspected.message}`,
            guidance:
              'Read-only commands never create or upgrade the state store. Run `tarlane deploy` after reviewing the account.',
          }),
        );
      }

      return Effect.fail(
        new CliOperatorError({
          reason: 'state_error',
          message: `Could not read Tarlane stage "${stage}" state: ${inspected.message}`,
        }),
      );
    }),
  );
});

/**
 * Bootstraps Alchemy's Cloudflare state store directly via `Cloudflare.bootstrap` with pinned auth.
 */
const liveBootstrapStateStore = Effect.fn('DeploymentEngine.liveBootstrapStateStore')(function* (
  target: ResolvedCloudflareTarget,
): Effect.fn.Return<void, CliOperatorError> {
  const providerEnv = yield* target.getCloudflareProviderEnv;
  yield* Effect.scoped(
    Effect.gen(function* () {
      const bootstrapLayer = Cloudflare.CloudflareApiLive().pipe(
        Layer.provideMerge(makeIsolatedAlchemistLayer(providerEnv, yield* makeAlchemyDir)),
      );
      const ctx = yield* Layer.build(bootstrapLayer);
      yield* Cloudflare.bootstrap({
        accountId: target.accountId,
        workerName: TARLANE_STATE_STORE,
        profile: target.profileName ?? 'default',
      }).pipe(Effect.provideContext(ctx));
    }),
  ).pipe(
    Effect.provideServiceEffect(Layer.CurrentMemoMap, Layer.makeMemoMap),
    Effect.catchCause((cause) => {
      const inspected = inspectErrorCause(cause, 'bootstrap failed');
      return Effect.fail(
        inspected.operator ??
          new CliOperatorError({
            reason: 'state_error',
            message: `Failed to bootstrap Cloudflare state store: ${inspected.message}.`,
          }),
      );
    }),
  );
});

/**
 * Evaluates a built `StackPlan` against fresh stage state, runs operator review/checkpoint,
 * rechecks state immediately before apply, and applies when approved.
 */
const reviewRecheckAndApply = Effect.fnUntraced(function* <R>(params: {
  readonly stackPlan: Alchemist.StackPlan;
  readonly alchemistCtx: Context.Context<Alchemist.Services>;
  readonly planParams: PlanAndApplyParams<R>;
}): Effect.fn.Return<PlanAndApplyResult, CliOperatorError, R> {
  const { stackPlan, alchemistCtx, planParams } = params;
  const store = yield* Effect.flatten(State.State).pipe(
    Effect.provideContext(stackPlan.context),
    Effect.catchCause((cause) => {
      const inspected = inspectErrorCause(cause, 'failed to open stage state');
      return Effect.fail(
        inspected.operator ??
          new CliOperatorError({
            reason: 'state_error',
            message: `Could not verify stage state while planning: ${inspected.message}.`,
          }),
      );
    }),
  );
  const freshBeforeReview = yield* readStageStateFromStore(store, planParams.stage);
  const classifiedBeforeReview = classifyPersistedStageState(freshBeforeReview);
  if (classifiedBeforeReview.kind === 'installed') {
    const mismatches = findPersistedRecordMismatches({
      record: classifiedBeforeReview.record,
      expectedAccountId: planParams.target.accountId,
      expectedStage: planParams.stage,
      resources: freshBeforeReview.resources,
    });
    if (mismatches.length > 0) {
      return yield* new CliOperatorError({
        reason: 'safety_blocked',
        message: `Persisted stage metadata mismatch detected during planning:\n- ${mismatches.join('\n- ')}`,
        guidance:
          'Verify the selected Cloudflare account, stage, and remote state before retrying.',
      });
    }
  }

  const planFingerprint = computeStageStateFingerprint(freshBeforeReview);
  const evaluatedPlan: EvaluatedPlan = {
    stackName: stackPlan.stack.name,
    stage: stackPlan.stack.stage,
    summary: summarizeStackPlan(stackPlan),
    resources: extractPlannedResourceEntries(stackPlan),
    stateFingerprint: planFingerprint,
  };
  const approved = yield* planParams.reviewPlan(evaluatedPlan);
  if (!approved) {
    return { plan: evaluatedPlan, applied: false } satisfies PlanAndApplyResult;
  }

  const freshBeforeApply = yield* readStageStateFromStore(store, planParams.stage);
  if (computeStageStateFingerprint(freshBeforeApply) !== planFingerprint) {
    return yield* new CliOperatorError({
      reason: 'safety_blocked',
      message:
        `Remote state for stage "${planParams.stage}" changed after plan review/checkpoint and ` +
        'before apply. Aborting apply to avoid overwriting concurrent changes.',
      guidance:
        'Serialize deployments per stage, inspect `tarlane status`, and re-run the command.',
    });
  }

  const appliedOutput = yield* Alchemist.apply(stackPlan).pipe(
    Effect.provideContext(alchemistCtx),
    Effect.catchCause((cause) => {
      const inspected = inspectErrorCause(cause, 'apply error');
      return Effect.fail(
        inspected.operator ??
          new CliOperatorError({
            reason: 'state_error',
            message: `Deployment apply failed: ${inspected.message}.`,
            guidance:
              'Your pre-change checkpoint (if captured) remains intact, but D1 migrations may already be applied. ' +
              'To continue an existing stage, re-run `tarlane upgrade` or `tarlane deploy --resume` with this same @tarlane/cli release. ' +
              'If a first install failed, run `tarlane status` for the recovery options.',
          }),
      );
    }),
  );
  const record = yield* decodeTarlaneOutputRecord(appliedOutput);
  return { plan: evaluatedPlan, applied: true, record } satisfies PlanAndApplyResult;
});

/**
 * Plans and optionally applies the packaged Tarlane stack inside one Alchemy scope with isolated
 * worker settings, pinned cloud auth (`CI='true'`), canonical state fingerprinting, and pre-apply
 * state recheck.
 */
const livePlanAndApply = Effect.fn('DeploymentEngine.livePlanAndApply')(function* <R>(
  params: PlanAndApplyParams<R>,
): Effect.fn.Return<PlanAndApplyResult, CliOperatorError, R> {
  const providerEnv = yield* params.target.getCloudflareProviderEnv;
  const workerEnvMap = buildIsolatedEnvMap(params.settings, params.suppliedSecrets);
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const alchemyDir = yield* makeAlchemyDir;
      const cloudConfigLayer = makePinnedConfigLayer(providerEnv, alchemyDir);
      const stack = createTarlaneStack({
        target: params.release.target,
        providers: Cloudflare.providers().pipe(Layer.provide(cloudConfigLayer)),
        state: tarlaneStateStore(params.target.accountId).pipe(Layer.provide(cloudConfigLayer)),
        isolatedEnv: workerEnvMap,
      });
      const planInput: AlchemistPlanInput = {
        stack,
        operation: 'deploy',
        stage: params.stage,
        updateStateStore: false,
      };
      if (params.target.profileName !== undefined) {
        planInput.profile = params.target.profileName;
      }

      const alchemistCtx = yield* Layer.build(makeIsolatedAlchemistLayer(providerEnv, alchemyDir));
      const stackPlan = yield* Alchemist.plan(planInput).pipe(
        Effect.provideContext(alchemistCtx),
        Effect.catchCause((cause) => {
          const inspected = inspectErrorCause(cause, 'plan error');
          return Effect.fail(
            inspected.operator ??
              new CliOperatorError({
                reason: 'state_error',
                message: `Deployment planning failed: ${inspected.message}.`,
              }),
          );
        }),
      );
      return yield* reviewRecheckAndApply({ stackPlan, alchemistCtx, planParams: params });
    }),
  ).pipe(
    Effect.provideServiceEffect(Layer.CurrentMemoMap, Layer.makeMemoMap),
    Effect.catchCause((cause) => {
      const inspected = inspectErrorCause(cause, 'unexpected failure');
      return Effect.fail(
        inspected.operator ??
          new CliOperatorError({
            reason: 'state_error',
            message: `Deployment runtime error: ${inspected.message}.`,
          }),
      );
    }),
  );
});

/**
 * Deployment engine wrapping `alchemy/Alchemist`, `@alchemy.run/cloudflare`, and the shared Tarlane
 * stack factory.
 */
export class DeploymentEngine extends Context.Service<DeploymentEngine, DeploymentEngineShape>()(
  '@tarlane/cli/DeploymentEngine',
) {
  /**
   * Live implementation backed by `alchemy/Alchemist` and `@alchemy.run/cloudflare`.
   */
  static readonly layerLive = Layer.effect(
    DeploymentEngine,
    Effect.gen(function* () {
      const baseClient = yield* HttpClient.HttpClient;
      const client = HttpClient.transform(baseClient, (effect) =>
        effect.pipe(
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        ),
      );
      return {
        inspectStage: ({ target, stage }) => liveInspectStage(client, target, stage),
        readStateStore: ({ target }) => liveReadStateStore(client, target),
        bootstrapStateStore: ({ target }) => liveBootstrapStateStore(target),
        planAndApply: (params) => livePlanAndApply(params),
        planAndDestroy: (params) => livePlanAndDestroy(params),
      };
    }),
  );

  /**
   * Deterministic recording test double for `DeploymentEngine`.
   */
  static makeTest(options: TestDeploymentEngineOptions): TestDeploymentEngineController {
    return createTestDeploymentEngine(DeploymentEngine, options);
  }
}

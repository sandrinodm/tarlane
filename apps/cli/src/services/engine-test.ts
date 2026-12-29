import { Effect, Layer } from 'effect';

import type { EvaluatedPlan, PlannedResourceAction } from '../policy/plan-safety.ts';
import type { DeploymentRecord, EffectiveSettings } from '../schemas.ts';
import type { PlanAndDestroyParams, PlanAndDestroyResult, StageStorage } from './engine-destroy.ts';
import type { StageInspectionResult } from './engine-state.ts';
import type {
  DeploymentEngineShape,
  PlanAndApplyParams,
  PlanAndApplyResult,
  TestDeploymentEngineController,
} from './engine.ts';
import type { StateStoreStatus } from './state-store.ts';

import { CliOperatorError } from '../errors.ts';
import { DEPLOYMENT_RECORD_SCHEMA_VERSION } from '../schemas.ts';
import { TARLANE_LOGICAL_IDS, TARLANE_STACK_NAME } from '../stack/stack.ts';
import { ABSENT_STAGE_FINGERPRINT } from './engine-state.ts';
import { assertUsableStateStore } from './state-store.ts';

/**
 * Options configuring the deterministic `DeploymentEngine` test double.
 */
export interface TestDeploymentEngineOptions {
  /**
   * Optional initial stage inspection fixtures keyed by stage name.
   */
  readonly initialStages?: Readonly<Record<string, StageInspectionResult>> | undefined;

  /**
   * Whether the account's state store exists before bootstrap.
   */
  readonly stateStoreExists?: boolean | undefined;

  /**
   * Status of an existing state store before it is updated; `current` when omitted.
   */
  readonly stateStore?: StateStoreStatus | undefined;

  /**
   * Optional callback replacing the default simulated plan.
   */
  readonly planOverride?: ((params: PlanAndApplyParams<unknown>) => EvaluatedPlan) | undefined;

  /**
   * Optional error returned when `apply` runs after approval.
   */
  readonly applyError?: CliOperatorError | undefined;

  /**
   * Storage that `planAndDestroy` finds in the saved state of the stage.
   */
  readonly storage?: StageStorage | undefined;

  /**
   * Simulated `workers.dev` subdomain used when custom domains are absent.
   */
  readonly generatedSubdomain?: string | undefined;
}

/**
 * Builds a default simulated `EvaluatedPlan` for the test double.
 */
function buildTestPlan(
  params: PlanAndApplyParams<unknown>,
  current: StageInspectionResult | undefined,
): EvaluatedPlan {
  const isExisting = current !== undefined && current.kind !== 'not_installed';
  const defaultAction: PlannedResourceAction = isExisting ? 'update' : 'create';
  return {
    stackName: TARLANE_STACK_NAME,
    stage: params.stage,
    summary: {
      create: isExisting ? 0 : 7,
      update: isExisting ? 3 : 0,
      adopted: 0,
      replace: 0,
      delete: 0,
      orphaned: 0,
      run: params.settings.adminEmail !== undefined ? 1 : 0,
      noop: isExisting ? 4 : 0,
    },
    resources: [
      {
        logicalId: TARLANE_LOGICAL_IDS.database,
        resourceType: 'Cloudflare.D1Database',
        action: isExisting ? 'noop' : 'create',
      },
      {
        logicalId: TARLANE_LOGICAL_IDS.bucket,
        resourceType: 'Cloudflare.R2.Bucket',
        action: isExisting ? 'noop' : 'create',
      },
      {
        logicalId: TARLANE_LOGICAL_IDS.oidcReplayHashSecret,
        resourceType: 'Alchemy.Random',
        action: isExisting ? 'noop' : 'create',
      },
      {
        logicalId: TARLANE_LOGICAL_IDS.sessionSecret,
        resourceType: 'Alchemy.Random',
        action: isExisting ? 'noop' : 'create',
      },
      {
        logicalId: TARLANE_LOGICAL_IDS.npmRegistry,
        resourceType: 'Cloudflare.Worker',
        action: defaultAction,
      },
      {
        logicalId: TARLANE_LOGICAL_IDS.dockerRegistry,
        resourceType: 'Cloudflare.Worker',
        action: defaultAction,
      },
      {
        logicalId: TARLANE_LOGICAL_IDS.web,
        resourceType: 'Cloudflare.Worker',
        action: defaultAction,
      },
    ],
    stateFingerprint:
      current !== undefined && 'stateFingerprint' in current
        ? current.stateFingerprint
        : ABSENT_STAGE_FINGERPRINT,
  };
}

/**
 * Builds a simulated plan that deletes the storage and Workers of a stage.
 */
function buildTestDestroyPlan(stage: string, stateFingerprint: string): EvaluatedPlan {
  const action: PlannedResourceAction = 'delete';
  const resources = [
    { logicalId: TARLANE_LOGICAL_IDS.database, resourceType: 'Cloudflare.D1Database', action },
    { logicalId: TARLANE_LOGICAL_IDS.bucket, resourceType: 'Cloudflare.R2.Bucket', action },
    { logicalId: TARLANE_LOGICAL_IDS.web, resourceType: 'Cloudflare.Worker', action },
  ];
  return {
    stackName: TARLANE_STACK_NAME,
    stage,
    summary: {
      create: 0,
      update: 0,
      adopted: 0,
      replace: 0,
      delete: resources.length,
      orphaned: 0,
      run: 0,
      noop: 0,
    },
    resources,
    stateFingerprint,
  };
}

/**
 * Extracts any previously recorded `DeploymentRecord` from an inspection fixture.
 */
function extractExistingTestRecord(
  current: StageInspectionResult | undefined,
): DeploymentRecord | undefined {
  if (current?.kind === 'installed') {
    return current.record;
  }

  if (current?.kind === 'incomplete') {
    return current.partialRecord;
  }

  return undefined;
}

/**
 * Lists login providers enabled in the test settings snapshot.
 */
function collectEnabledTestProviders(
  settings: EffectiveSettings,
): ReadonlyArray<'auth0' | 'github' | 'google' | 'okta'> {
  const providers: Array<'auth0' | 'github' | 'google' | 'okta'> = [];
  if (settings.auth0ClientId && settings.auth0Issuer) {
    providers.push('auth0');
  }

  if (settings.githubClientId) {
    providers.push('github');
  }

  if (settings.googleClientId) {
    providers.push('google');
  }

  if (settings.oktaClientId && settings.oktaIssuer) {
    providers.push('okta');
  }

  return providers;
}

/**
 * Partial resource identifiers of an existing stage fixture.
 */
type PartialResourceIds = {
  readonly [K in keyof DeploymentRecord['resources']]?: string | undefined;
};

/**
 * Selects the identifier of an existing record, or the default.
 */
function pickResourceId(
  prev: PartialResourceIds,
  key: keyof DeploymentRecord['resources'],
  fallback: string,
): string {
  return prev[key] ?? fallback;
}

/**
 * Preserves existing persistent resource IDs across test updates, generating defaults on fresh
 * install.
 */
function buildTestResources(
  params: PlanAndApplyParams<unknown>,
  existing: DeploymentRecord | undefined,
): DeploymentRecord['resources'] {
  const version = params.release.manifest.releaseVersion;
  const prev: PartialResourceIds = existing !== undefined ? existing.resources : {};
  const { stage } = params;
  return {
    databaseId: pickResourceId(prev, 'databaseId', `d1-${stage}-uuid`),
    databaseName: pickResourceId(prev, 'databaseName', `tarlane-${stage}-registry`),
    bucketName: pickResourceId(prev, 'bucketName', `tarlane-${stage}-artifacts`),
    downloadsDataset: pickResourceId(
      prev,
      'downloadsDataset',
      `tarlane_npm_${stage}_0123456789abcdef`,
    ),
    npmWorkerName: pickResourceId(prev, 'npmWorkerName', `tarlane-${stage}-npm`),
    npmVersionId: `ver-npm-${version}`,
    dockerWorkerName: pickResourceId(prev, 'dockerWorkerName', `tarlane-${stage}-docker`),
    dockerVersionId: `ver-docker-${version}`,
    webWorkerName: pickResourceId(prev, 'webWorkerName', `tarlane-${stage}-web`),
    webVersionId: `ver-web-${version}`,
  };
}

/**
 * Constructs a simulated persisted `DeploymentRecord` for the test double after apply.
 */
function buildTestAppliedRecord(
  params: PlanAndApplyParams<unknown>,
  current: StageInspectionResult | undefined,
  subdomain: string,
): DeploymentRecord {
  const existingRecord = extractExistingTestRecord(current);
  const { settings } = params;
  const providers = collectEnabledTestProviders(settings);
  const secretNames = [...params.suppliedSecrets.keys()].toSorted((a, b) => a.localeCompare(b));
  const hasCustomDomain =
    settings.webDomain !== undefined ||
    settings.npmDomain !== undefined ||
    settings.dockerDomain !== undefined;
  return {
    schemaVersion: DEPLOYMENT_RECORD_SCHEMA_VERSION,
    stackName: TARLANE_STACK_NAME,
    stage: params.stage,
    accountId: params.target.accountId,
    releaseVersion: params.release.manifest.releaseVersion,
    manifestSchemaVersion: params.release.manifest.schemaVersion,
    resources: buildTestResources(params, existingRecord),
    urls: {
      web:
        settings.webDomain !== undefined
          ? `https://${settings.webDomain}`
          : `https://tarlane-${params.stage}-web.${subdomain}`,
      npmRegistry:
        settings.npmDomain !== undefined
          ? `https://${settings.npmDomain}`
          : `https://tarlane-${params.stage}-npm.${subdomain}`,
      dockerRegistry:
        settings.dockerDomain !== undefined
          ? `https://${settings.dockerDomain}`
          : `https://tarlane-${params.stage}-docker.${subdomain}`,
    },
    settings,
    enabledProviders: providers,
    requiredSecrets: secretNames,
    migrations: params.release.manifest.migrations.map((m) => ({ name: m.name, sha256: m.sha256 })),
    onboarding: {
      status: providers.length > 0 ? 'configured' : 'pending_provider',
      domainMode: hasCustomDomain ? 'custom' : 'workers_dev',
      adminSeedConfigured: settings.adminEmail !== undefined,
    },
  };
}

/**
 * Simulates `planAndDestroy` against the in-memory stages of the test double.
 */
const destroyTestStage = Effect.fnUntraced(function* <R>(
  params: PlanAndDestroyParams<R>,
  state: {
    readonly options: TestDeploymentEngineOptions;
    readonly stages: Map<string, StageInspectionResult>;
    readonly destroyedStages: Array<string>;
  },
): Effect.fn.Return<PlanAndDestroyResult, CliOperatorError, R> {
  const { options, stages, destroyedStages } = state;
  /**
   * Reads the current state fingerprint of the stage.
   */
  const readFingerprint = () =>
    stages.get(params.stage)?.stateFingerprint ?? ABSENT_STAGE_FINGERPRINT;
  const stateChanged = new CliOperatorError({
    reason: 'safety_blocked',
    message: `Remote state for stage "${params.stage}" changed. Nothing was deleted.`,
  });
  const plan = buildTestDestroyPlan(params.stage, readFingerprint());
  if (plan.stateFingerprint !== params.expectedStateFingerprint) {
    return yield* stateChanged;
  }

  const approved = yield* params.review(
    plan,
    options.storage ?? {
      databaseIds: [`d1-${params.stage}-uuid`],
      bucketNames: [`tarlane-${params.stage}-artifacts`],
      unidentified: [],
    },
  );
  if (!approved) {
    return { plan, destroyed: false };
  }

  if (readFingerprint() !== plan.stateFingerprint) {
    return yield* stateChanged;
  }

  if (options.applyError !== undefined) {
    return yield* options.applyError;
  }

  stages.delete(params.stage);
  destroyedStages.push(params.stage);
  return { plan, destroyed: true };
});

/**
 * Builds the deterministic recording test controller backing `DeploymentEngine.makeTest`.
 */
export function createTestDeploymentEngine<S>(
  service: { readonly key: string } & Parameters<typeof Layer.succeed<S, DeploymentEngineShape>>[0],
  options: TestDeploymentEngineOptions,
): Omit<TestDeploymentEngineController, 'layer'> & { readonly layer: Layer.Layer<S> } {
  const stages = new Map<string, StageInspectionResult>(
    Object.entries(options.initialStages ?? {}),
  );
  let stateStore: StateStoreStatus =
    options.stateStoreExists === false
      ? { kind: 'absent' }
      : (options.stateStore ?? { kind: 'current' });
  const appliedRuns: TestDeploymentEngineController['appliedRuns'] = [];
  const destroyedStages: Array<string> = [];
  const bootstrapCalls: Array<string> = [];
  const subdomain = options.generatedSubdomain ?? 'acme.workers.dev';

  const layer = Layer.succeed(service, {
    inspectStage: ({ stage }) =>
      Effect.gen(function* () {
        const stateStoreExists = stateStore.kind !== 'absent';
        if (stateStoreExists) {
          yield* assertUsableStateStore(stateStore);
        }

        const notInstalled: StageInspectionResult = {
          kind: 'not_installed',
          stateStoreExists,
          stateFingerprint: ABSENT_STAGE_FINGERPRINT,
        };
        return stateStoreExists ? (stages.get(stage) ?? notInstalled) : notInstalled;
      }),
    readStateStore: () => Effect.sync(() => stateStore),
    bootstrapStateStore: ({ target }) =>
      Effect.sync(() => {
        bootstrapCalls.push(target.accountId);
        stateStore = { kind: 'current' };
      }),
    planAndApply: (params) =>
      Effect.gen(function* () {
        const current = stages.get(params.stage);
        const computedPlan =
          options.planOverride !== undefined
            ? options.planOverride(params)
            : buildTestPlan(params, current);
        const approved = yield* params.reviewPlan(computedPlan);
        if (!approved) {
          return { plan: computedPlan, applied: false } satisfies PlanAndApplyResult;
        }

        // Mirror live engine's pre-apply recheck against concurrent stage changes during review.
        const latestAfterReview = stages.get(params.stage);
        const latestFingerprint =
          latestAfterReview !== undefined && 'stateFingerprint' in latestAfterReview
            ? latestAfterReview.stateFingerprint
            : ABSENT_STAGE_FINGERPRINT;
        if (latestFingerprint !== computedPlan.stateFingerprint) {
          return yield* new CliOperatorError({
            reason: 'safety_blocked',
            message:
              `Remote state for stage "${params.stage}" changed after plan review/checkpoint and ` +
              'before apply. Aborting apply to avoid overwriting concurrent changes.',
          });
        }

        if (options.applyError !== undefined) {
          return yield* options.applyError;
        }

        const newRecord = buildTestAppliedRecord(params, current, subdomain);
        appliedRuns.push({
          stage: params.stage,
          releaseVersion: params.release.manifest.releaseVersion,
          settings: params.settings,
          secretNames: newRecord.requiredSecrets,
        });
        stages.set(params.stage, {
          kind: 'installed',
          stateStoreExists: true,
          record: newRecord,
          stateFingerprint: `fp-${params.release.manifest.releaseVersion}-${appliedRuns.length}`,
        });
        return {
          plan: computedPlan,
          applied: true,
          record: newRecord,
        } satisfies PlanAndApplyResult;
      }),
    planAndDestroy: (params) => destroyTestStage(params, { options, stages, destroyedStages }),
  });

  return { stages, appliedRuns, destroyedStages, bootstrapCalls, layer };
}

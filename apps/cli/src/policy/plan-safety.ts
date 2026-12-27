import { Effect } from 'effect';

import { CliOperatorError } from '../errors.ts';
import { TARLANE_LOGICAL_IDS } from '../stack/stack.ts';

/**
 * Planned action kind for a single Alchemy resource.
 */
export type PlannedResourceAction =
  | 'create'
  | 'update'
  | 'replace'
  | 'delete'
  | 'noop'
  | 'adopted'
  | 'orphaned';

/**
 * Normalized summary of one resource in a computed plan.
 */
export interface PlannedResourceEntry {
  /**
   * Resource logical ID (for example `Registry`, `Artifacts`, `Web`).
   */
  readonly logicalId: string;

  /**
   * Resource type (for example `Cloudflare.D1Database`, `Cloudflare.Worker`).
   */
  readonly resourceType: string;

  /**
   * Planned operation on this resource.
   */
  readonly action: PlannedResourceAction;

  /**
   * Optional list of changed binding names observed on this resource.
   */
  readonly changedBindings?: ReadonlyArray<string> | undefined;

  /**
   * Optional reason why the resource is changing.
   */
  readonly reason?: string | undefined;
}

/**
 * Normalized aggregate counts for a computed plan.
 */
interface PlanSummaryCounts {
  /**
   * Resources to be created.
   */
  readonly create: number;

  /**
   * Resources to be updated in place.
   */
  readonly update: number;

  /**
   * Pre-existing resources to be implicitly adopted.
   */
  readonly adopted: number;

  /**
   * Resources to be replaced (delete + recreate).
   */
  readonly replace: number;

  /**
   * Resources to be deleted.
   */
  readonly delete: number;

  /**
   * Orphaned resources to be deleted.
   */
  readonly orphaned: number;

  /**
   * Stack actions (for example `SeedAdminUser`) that will run.
   */
  readonly run: number;

  /**
   * Unchanged resources.
   */
  readonly noop: number;
}

/**
 * Serializable representation of a planned deployment evaluated before apply.
 */
export interface EvaluatedPlan {
  /**
   * Stack name (must be `Tarlane`).
   */
  readonly stackName: string;

  /**
   * Deployment stage name.
   */
  readonly stage: string;

  /**
   * Aggregate plan counts.
   */
  readonly summary: PlanSummaryCounts;

  /**
   * Per-resource planned actions.
   */
  readonly resources: ReadonlyArray<PlannedResourceEntry>;

  /**
   * Deterministic fingerprint of the state revision this plan was computed against.
   */
  readonly stateFingerprint: string;
}

/**
 * Persistent stateful resources whose destruction, replacement, or unplanned recreation on update
 * would strand or lose production data or invalidate active sessions/nonces.
 */
export const PERSISTENT_RESOURCE_IDS: ReadonlySet<string> = new Set([
  TARLANE_LOGICAL_IDS.database,
  TARLANE_LOGICAL_IDS.bucket,
  TARLANE_LOGICAL_IDS.oidcReplayHashSecret,
  TARLANE_LOGICAL_IDS.sessionSecret,
  TARLANE_LOGICAL_IDS.downloads,
]);

/**
 * Critical data and generated-secret Worker binding names whose unexpected reassignment is blocked.
 */
export const CRITICAL_DATA_BINDINGS: ReadonlySet<string> = new Set([
  'DB',
  'BUCKET',
  'SESSION_SECRET',
  'OIDC_REPLAY_HASH_SECRET',
]);

/**
 * Violation detected by {@link evaluatePlanSafety}.
 */
export interface PlanSafetyViolation {
  /**
   * Stable machine-readable violation code.
   */
  readonly code:
    | 'delete_blocked'
    | 'replace_blocked'
    | 'orphan_blocked'
    | 'adoption_blocked'
    | 'unplanned_persistent_create'
    | 'critical_binding_change'
    | 'stale_plan';

  /**
   * Affected resource logical ID, if specific to one resource.
   */
  readonly logicalId?: string | undefined;

  /**
   * Human-readable explanation of why the plan is unsafe.
   */
  readonly detail: string;
}

/**
 * Evaluates safety violations for a single planned resource entry.
 */
function checkResourceViolations(
  resource: PlannedResourceEntry,
  isExistingDeployment: boolean,
): ReadonlyArray<PlanSafetyViolation> {
  const violations: Array<PlanSafetyViolation> = [];
  const isPersistent = PERSISTENT_RESOURCE_IDS.has(resource.logicalId);

  if (resource.action === 'delete') {
    violations.push({
      code: 'delete_blocked',
      logicalId: resource.logicalId,
      detail: isPersistent
        ? `Refusing to delete persistent resource "${resource.logicalId}" (${resource.resourceType}).`
        : `Refusing unexpected deletion of resource "${resource.logicalId}" (${resource.resourceType}).`,
    });
  } else if (resource.action === 'replace') {
    violations.push({
      code: 'replace_blocked',
      logicalId: resource.logicalId,
      detail: isPersistent
        ? `Refusing to replace persistent resource "${resource.logicalId}" (${resource.resourceType}); replacement would destroy or strand data.`
        : `Refusing unexpected replacement of resource "${resource.logicalId}" (${resource.resourceType}).`,
    });
  } else if (resource.action === 'orphaned') {
    violations.push({
      code: 'orphan_blocked',
      logicalId: resource.logicalId,
      detail: `Refusing to orphan or drop tracked resource "${resource.logicalId}" (${resource.resourceType}).`,
    });
  } else if (resource.action === 'adopted') {
    violations.push({
      code: 'adoption_blocked',
      logicalId: resource.logicalId,
      detail: `Refusing implicit adoption of unmanaged resource "${resource.logicalId}" (${resource.resourceType}).`,
    });
  } else if (resource.action === 'create' && isExistingDeployment && isPersistent) {
    violations.push({
      code: 'unplanned_persistent_create',
      logicalId: resource.logicalId,
      detail:
        `Refusing unplanned creation of persistent resource "${resource.logicalId}" ` +
        `(${resource.resourceType}) on an existing deployment.`,
    });
  }

  if (isExistingDeployment && resource.changedBindings !== undefined) {
    for (const binding of resource.changedBindings) {
      if (CRITICAL_DATA_BINDINGS.has(binding)) {
        violations.push({
          code: 'critical_binding_change',
          logicalId: resource.logicalId,
          detail: `Refusing unexpected change to critical data binding "${binding}" on "${resource.logicalId}".`,
        });
      }
    }
  }

  return violations;
}

/**
 * Checks aggregate plan summary counters for any blocked operations not already reported per row.
 */
function checkSummaryViolations(
  summary: PlanSummaryCounts,
  existing: ReadonlyArray<PlanSafetyViolation>,
): ReadonlyArray<PlanSafetyViolation> {
  const checks: ReadonlyArray<{
    readonly count: number;
    readonly code: PlanSafetyViolation['code'];
    readonly label: string;
  }> = [
    { count: summary.delete, code: 'delete_blocked', label: 'resource deletion(s)' },
    { count: summary.replace, code: 'replace_blocked', label: 'resource replacement(s)' },
    { count: summary.orphaned, code: 'orphan_blocked', label: 'orphaned resource removal(s)' },
    { count: summary.adopted, code: 'adoption_blocked', label: 'implicit adoption(s)' },
  ];

  const added: Array<PlanSafetyViolation> = [];
  for (const check of checks) {
    if (check.count > 0 && !existing.some((v) => v.code === check.code)) {
      added.push({
        code: check.code,
        detail: `Plan proposes ${check.count} ${check.label}, which is blocked.`,
      });
    }
  }

  return added;
}

/**
 * Pure evaluation of plan safety violations across deploy, configure, upgrade, and rollback.
 */
export function evaluatePlanSafety(params: {
  readonly plan: EvaluatedPlan;
  readonly isExistingDeployment: boolean;
  readonly expectedStateFingerprint?: string | undefined;
}): ReadonlyArray<PlanSafetyViolation> {
  const { plan, isExistingDeployment, expectedStateFingerprint } = params;
  const violations: Array<PlanSafetyViolation> = [];
  if (
    expectedStateFingerprint !== undefined &&
    plan.stateFingerprint !== expectedStateFingerprint
  ) {
    violations.push({
      code: 'stale_plan',
      detail:
        'Remote stage state changed while planning (concurrent or stale plan detected). Re-run ' +
        'the command to inspect the current state before applying.',
    });
  }

  for (const resource of plan.resources) {
    violations.push(...checkResourceViolations(resource, isExistingDeployment));
  }

  violations.push(...checkSummaryViolations(plan.summary, violations));
  return violations;
}

/**
 * Enforces {@link evaluatePlanSafety} as an Effect, failing with `CliOperatorError(safety_blocked)`
 * if any violation is present. Cannot be overridden by `--yes`.
 */
export const assertSafePlan = Effect.fn('Cli.assertSafePlan')(function* (params: {
  readonly plan: EvaluatedPlan;
  readonly isExistingDeployment: boolean;
  readonly expectedStateFingerprint?: string | undefined;
}) {
  const violations = evaluatePlanSafety(params);
  if (violations.length === 0) {
    return undefined;
  }

  const lines = violations.map((violation) => `- ${violation.detail}`).join('\n');
  return yield* new CliOperatorError({
    reason: 'safety_blocked',
    message: `Blocked unsafe deployment plan for Tarlane stage "${params.plan.stage}":\n${lines}`,
    guidance:
      'Safety blocks cannot be bypassed with --yes. Verify the selected account, stage, and ' +
      'remote state before retrying.',
  });
});

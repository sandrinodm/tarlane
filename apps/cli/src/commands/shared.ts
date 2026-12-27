import { Effect, Redacted } from 'effect';

import type { DoctorCheckResult, EndpointProbeResponse } from '../policy/doctor.ts';
import type { EvaluatedPlan } from '../policy/plan-safety.ts';
import type { DeploymentRecord } from '../schemas.ts';
import type { ResolvedCloudflareTarget } from '../services/auth.ts';
import type { CloudflareOps } from '../services/cloudflare-ops.ts';

import { CliOperatorError } from '../errors.ts';
import { npxCommand } from '../policy/cli-command.ts';
import {
  allRequiredChecksPassed,
  evaluateConfigurationChecks,
  evaluateDashboardProbe,
  evaluateDockerV2Probe,
  evaluateNpmPingProbe,
} from '../policy/doctor.ts';
import {
  assertRequiredSecretsSupplied,
  providerCallbackUrls,
  readSecretsFromEnv,
} from '../policy/settings.ts';
import { OperatorConsole } from '../services/console.ts';
import { HealthProber } from '../services/prober.ts';
import { verifyRecordedStorage } from './preflight.ts';

export {
  assertSettingsTargetConsistency,
  preflightExistingManagedStage,
  resolveConfigTargetOverrides,
  validateStageName,
} from './preflight.ts';

/**
 * Times each endpoint is probed at most right after a deployment was applied.
 */
const POST_APPLY_PROBE_ATTEMPTS = 4;

/**
 * Formats a `DoctorCheckResult.status` as a fixed-width console badge.
 */
export function formatDoctorMarker(status: DoctorCheckResult['status']): 'PASS' | 'WARN' | 'FAIL' {
  if (status === 'pass') {
    return 'PASS';
  }

  return status === 'warn' ? 'WARN' : 'FAIL';
}

/**
 * Formats a concise, non-sensitive summary of a computed plan for operator review.
 */
export function formatPlanSummaryLines(plan: EvaluatedPlan): ReadonlyArray<string> {
  const lines = [
    `Plan for ${plan.stackName} (stage: ${plan.stage}): ` +
      `create=${plan.summary.create}, update=${plan.summary.update}, ` +
      `replace=${plan.summary.replace}, delete=${plan.summary.delete}, ` +
      `orphaned=${plan.summary.orphaned}, adopted=${plan.summary.adopted}, ` +
      `actions=${plan.summary.run}, unchanged=${plan.summary.noop}`,
  ];
  for (const resource of plan.resources) {
    lines.push(`  [${resource.action}] ${resource.logicalId} (${resource.resourceType})`);
  }

  return lines;
}

/**
 * Returns whether the operator approves a change. `--yes` approves it; without a prompt to ask in
 * (`--non-interactive` or no terminal) it fails instead of assuming an answer.
 */
export const confirmChange = Effect.fnUntraced(function* (params: {
  readonly yes: boolean;
  readonly interactive: boolean;
  readonly message: string;
  readonly initial: boolean;
}): Effect.fn.Return<boolean, CliOperatorError, OperatorConsole> {
  if (params.yes) {
    return true;
  }

  if (!params.interactive) {
    return yield* new CliOperatorError({
      reason: 'validation_failed',
      message: `This needs a confirmation: ${params.message}`,
      guidance: 'Review the output above, then pass `--yes` to approve it without a prompt.',
    });
  }

  const console = yield* OperatorConsole;
  return yield* console.promptConfirm({ message: params.message, initial: params.initial });
});

/**
 * Formats exact OAuth/OIDC callback URLs for a dashboard URL or hostname.
 */
export function formatCallbackLines(webUrlOrHost: string): ReadonlyArray<string> {
  const callbacks = providerCallbackUrls(webUrlOrHost);
  return [
    'Register the callback URL for each enabled login provider:',
    `  Okta:   ${callbacks.okta}`,
    `  Auth0:  ${callbacks.auth0}`,
    `  GitHub: ${callbacks.github}`,
    `  Google: ${callbacks.google}`,
  ];
}

/**
 * Collects ONLY the required operator secrets for this stage from `env`, prompting interactively
 * with masked input for any missing secret when `interactive` is true. Unrelated ambient secrets in
 * `env` are ignored so they never activate disabled optional features.
 */
export const collectOperatorSecrets = Effect.fn('Cli.collectOperatorSecrets')(function* (params: {
  readonly previousRequiredSecrets: ReadonlyArray<string>;
  readonly desiredRequiredSecrets: ReadonlyArray<string>;
  readonly explicitlyDisabledSecrets?: ReadonlySet<string> | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly interactive: boolean;
}) {
  const console = yield* OperatorConsole;
  const disabled = params.explicitlyDisabledSecrets ?? new Set<string>();
  const needed = new Set<string>(params.desiredRequiredSecrets);
  for (const prev of params.previousRequiredSecrets) {
    if (!disabled.has(prev)) {
      needed.add(prev);
    }
  }

  const secrets = readSecretsFromEnv(params.env, needed);
  yield* Effect.forEach([...secrets.values()], (secret) => console.registerSecret(secret), {
    concurrency: 1,
  });

  if (params.interactive) {
    for (const name of [...needed].toSorted((a, b) => a.localeCompare(b))) {
      const existing = secrets.get(name);
      if (existing === undefined || Redacted.value(existing).trim().length === 0) {
        const entered = yield* console.promptSecret({
          message: `Enter value for required secret ${name}`,
        });
        secrets.set(name, entered);
      }
    }
  }

  const verifiedNames = yield* assertRequiredSecretsSupplied({
    previousRequiredSecrets: params.previousRequiredSecrets,
    desiredRequiredSecrets: params.desiredRequiredSecrets,
    suppliedSecrets: secrets,
    explicitlyDisabledSecrets: params.explicitlyDisabledSecrets,
  });

  return { secrets, verifiedNames };
});

/**
 * Prints the login provider callbacks and the command that finishes onboarding a stage.
 */
export const printLoginSetupSteps = Effect.fnUntraced(function* (record: DeploymentRecord) {
  const console = yield* OperatorConsole;
  for (const line of formatCallbackLines(record.urls.web)) {
    yield* console.writeOut(line);
  }

  const resume = npxCommand(record.releaseVersion, `deploy --stage ${record.stage} --resume`);
  yield* console.writeOut(`Next step: register the callback above, then run \`${resume}\`.`);
});

/**
 * Probes an endpoint until its check passes or `maxAttempts` is reached, and returns the last
 * result. Probes only read, so repeating them is safe.
 */
const probeEndpoint = Effect.fnUntraced(function* (params: {
  readonly url: string;
  readonly evaluate: (probe: EndpointProbeResponse) => DoctorCheckResult;
  readonly maxAttempts: number;
}) {
  const prober = yield* HealthProber;
  let check = params.evaluate(yield* prober.probeUrl(params.url));
  for (let attempt = 1; attempt < params.maxAttempts && check.status === 'fail'; attempt += 1) {
    yield* prober.waitBeforeRetry;
    check = params.evaluate(yield* prober.probeUrl(params.url));
  }

  return check.status === 'fail' && params.maxAttempts > 1
    ? { ...check, detail: `${check.detail} (after ${params.maxAttempts} attempts)` }
    : check;
});

/**
 * Runs all read-only doctor checks for an installed deployment record. Set `justApplied` after a
 * deployment: Workers and domains take a moment to propagate, so failed endpoint probes are then
 * repeated a few times.
 */
export const executeDoctorChecks = Effect.fn('Cli.executeDoctorChecks')(function* (params: {
  readonly target: ResolvedCloudflareTarget;
  readonly record: DeploymentRecord;
  readonly justApplied?: boolean | undefined;
}): Effect.fn.Return<
  {
    readonly checks: ReadonlyArray<DoctorCheckResult>;
    readonly passed: boolean;
  },
  CliOperatorError,
  CloudflareOps | HealthProber
> {
  const storage = yield* verifyRecordedStorage(params.target, params.record);
  const configChecks = evaluateConfigurationChecks({
    record: params.record,
    liveDatabaseIdMatch: storage.databaseExists,
    liveBucketMatch: storage.bucketExists,
    missingBindings: storage.missingResources,
  });

  const webUrl = `${params.record.urls.web.replace(/\/+$/u, '')}/login`;
  const npmUrl = `${params.record.urls.npmRegistry.replace(/\/+$/u, '')}/-/ping`;
  const dockerUrl = `${params.record.urls.dockerRegistry.replace(/\/+$/u, '')}/v2/`;
  const maxAttempts = params.justApplied === true ? POST_APPLY_PROBE_ATTEMPTS : 1;
  const { registryRequireAuth, dockerRequireAuth } = params.record.settings;
  const probeChecks = yield* Effect.all(
    [
      probeEndpoint({ url: webUrl, evaluate: evaluateDashboardProbe, maxAttempts }),
      probeEndpoint({
        url: npmUrl,
        evaluate: (probe) => evaluateNpmPingProbe(probe, registryRequireAuth),
        maxAttempts,
      }),
      probeEndpoint({
        url: dockerUrl,
        evaluate: (probe) => evaluateDockerV2Probe(probe, dockerRequireAuth),
        maxAttempts,
      }),
    ],
    { concurrency: 3 },
  );
  const checks: ReadonlyArray<DoctorCheckResult> = [...configChecks, ...probeChecks];
  return { checks, passed: allRequiredChecksPassed(checks) };
});

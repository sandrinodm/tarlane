import { Schema } from 'effect';

import type { DeploymentRecord } from '../schemas.ts';

import { npxCommand } from './cli-command.ts';

/**
 * Status of an individual doctor check.
 */
type DoctorCheckStatus = 'pass' | 'warn' | 'fail';

/**
 * One diagnostic check emitted by `tarlane doctor`.
 */
export interface DoctorCheckResult {
  /**
   * Stable check identifier.
   */
  readonly id: string;

  /**
   * Human-readable check label.
   */
  readonly label: string;

  /**
   * Outcome of the check.
   */
  readonly status: DoctorCheckStatus;

  /**
   * Whether a failure on this check causes `tarlane doctor` to exit non-zero.
   */
  readonly required: boolean;

  /**
   * Concise observation or remediation detail.
   */
  readonly detail: string;
}

/**
 * Identifier of the check that requires a dashboard login provider.
 */
const LOGIN_PROVIDER_CHECK_ID = 'config.login_provider';

/**
 * Raw HTTP response metadata returned by the live or fake health prober.
 */
export interface EndpointProbeResponse {
  /**
   * Target URL that was probed.
   */
  readonly url: string;

  /**
   * HTTP status code, or `undefined` on transport failure.
   */
  readonly status: number | undefined;

  /**
   * Lowercase response headers.
   */
  readonly headers: Readonly<Record<string, string>>;

  /**
   * Truncated response body text (bounded and non-sensitive).
   */
  readonly body: string;

  /**
   * Optional transport error summary when the request could not complete.
   */
  readonly transportError?: string | undefined;
}

/**
 * Schema for decoding the `code` field from an npm error JSON payload.
 */
const NpmErrorCodeJson = Schema.fromJsonString(
  Schema.Struct({
    /**
     * Registry error code string (expected `E_AUTH_REQUIRED`).
     */
    code: Schema.String,
  }),
);

/**
 * Scope notice displayed by `tarlane doctor` so operators never confuse unauthenticated endpoint
 * reachability with an end-to-end authenticated workflow.
 */
export const DOCTOR_SCOPE_NOTICE =
  'Doctor verifies binding/configuration presence and unauthenticated HTTP endpoint contracts ' +
  'without sending admin credentials. Passing checks confirm connectivity and auth gates, NOT ' +
  'an end-to-end dashboard sign-in, npm publish, Docker push, or artifact read.';

/**
 * Evaluates the dashboard `/login` probe response.
 */
export function evaluateDashboardProbe(probe: EndpointProbeResponse): DoctorCheckResult {
  if (probe.transportError !== undefined || probe.status === undefined) {
    return {
      id: 'probe.web.login',
      label: 'Dashboard /login',
      status: 'fail',
      required: true,
      detail: `Request to ${probe.url} failed: ${probe.transportError ?? 'no status received'}`,
    };
  }

  if (probe.status !== 200) {
    return {
      id: 'probe.web.login',
      label: 'Dashboard /login',
      status: 'fail',
      required: true,
      detail: `Expected HTTP 200 from ${probe.url}, received HTTP ${probe.status}.`,
    };
  }

  return {
    id: 'probe.web.login',
    label: 'Dashboard /login',
    status: 'pass',
    required: true,
    detail: `HTTP 200 OK from ${probe.url} (unauthenticated reachability only).`,
  };
}

/**
 * Evaluates the npm registry `/-/ping` probe response against the stage's `registryRequireAuth`
 * policy.
 */
export function evaluateNpmPingProbe(
  probe: EndpointProbeResponse,
  requireAuth: boolean,
): DoctorCheckResult {
  if (probe.transportError !== undefined || probe.status === undefined) {
    return {
      id: 'probe.npm.ping',
      label: 'npm registry /-/ping',
      status: 'fail',
      required: true,
      detail: `Request to ${probe.url} failed: ${probe.transportError ?? 'no status received'}`,
    };
  }

  if (requireAuth) {
    const decoded = Schema.decodeOption(NpmErrorCodeJson)(probe.body);
    const errorCode = decoded._tag === 'Some' ? decoded.value.code : undefined;
    if (probe.status === 401 && errorCode === 'E_AUTH_REQUIRED') {
      return {
        id: 'probe.npm.ping',
        label: 'npm registry /-/ping',
        status: 'pass',
        required: true,
        detail: `HTTP 401 with E_AUTH_REQUIRED from ${probe.url} (private auth gate active).`,
      };
    }

    return {
      id: 'probe.npm.ping',
      label: 'npm registry /-/ping',
      status: 'fail',
      required: true,
      detail:
        `Expected HTTP 401 with JSON code "E_AUTH_REQUIRED" for private npm registry at ` +
        `${probe.url}, received HTTP ${probe.status} (code=${errorCode ?? 'missing'}).`,
    };
  }

  if (probe.status === 200) {
    return {
      id: 'probe.npm.ping',
      label: 'npm registry /-/ping',
      status: 'pass',
      required: true,
      detail: `HTTP 200 OK from ${probe.url} (public npm registry reachable).`,
    };
  }

  return {
    id: 'probe.npm.ping',
    label: 'npm registry /-/ping',
    status: 'fail',
    required: true,
    detail: `Expected HTTP 200 for public npm registry at ${probe.url}, received HTTP ${probe.status}.`,
  };
}

/**
 * Evaluates the Docker registry `/v2/` probe response against the stage's `dockerRequireAuth`
 * policy.
 */
export function evaluateDockerV2Probe(
  probe: EndpointProbeResponse,
  requireAuth: boolean,
): DoctorCheckResult {
  if (probe.transportError !== undefined || probe.status === undefined) {
    return {
      id: 'probe.docker.v2',
      label: 'Docker registry /v2/',
      status: 'fail',
      required: true,
      detail: `Request to ${probe.url} failed: ${probe.transportError ?? 'no status received'}`,
    };
  }

  if (requireAuth) {
    const challenge = probe.headers['www-authenticate'] ?? '';
    const hasBearerChallenge =
      /^Bearer\s+/i.test(challenge) &&
      /realm="[^"]+"/i.test(challenge) &&
      /service="[^"]+"/i.test(challenge);
    if (probe.status === 401 && hasBearerChallenge) {
      return {
        id: 'probe.docker.v2',
        label: 'Docker registry /v2/',
        status: 'pass',
        required: true,
        detail: `HTTP 401 with Bearer challenge from ${probe.url} (private OCI auth gate active).`,
      };
    }

    return {
      id: 'probe.docker.v2',
      label: 'Docker registry /v2/',
      status: 'fail',
      required: true,
      detail:
        `Expected HTTP 401 with Bearer realm/service WWW-Authenticate challenge from ` +
        `${probe.url}, received HTTP ${probe.status} (WWW-Authenticate=${challenge || 'missing'}).`,
    };
  }

  if (probe.status === 200) {
    return {
      id: 'probe.docker.v2',
      label: 'Docker registry /v2/',
      status: 'pass',
      required: true,
      detail: `HTTP 200 OK from ${probe.url} (public Docker registry reachable).`,
    };
  }

  return {
    id: 'probe.docker.v2',
    label: 'Docker registry /v2/',
    status: 'fail',
    required: true,
    detail: `Expected HTTP 200 for public Docker registry at ${probe.url}, received HTTP ${probe.status}.`,
  };
}

/**
 * Evaluates storage reconciliation status for D1 and R2 bindings.
 */
function buildStorageCheck(params: {
  readonly record: DeploymentRecord;
  readonly liveDatabaseIdMatch: boolean;
  readonly liveBucketMatch: boolean;
  readonly missingBindings: ReadonlyArray<string>;
}): DoctorCheckResult {
  const problems: Array<string> = [];
  if (!params.liveDatabaseIdMatch) {
    problems.push(`D1 database ${params.record.resources.databaseId} not reconciled.`);
  }

  if (!params.liveBucketMatch) {
    problems.push(`R2 bucket ${params.record.resources.bucketName} not reconciled.`);
  }

  if (params.missingBindings.length > 0) {
    problems.push(`Missing resource(s) or binding(s): ${params.missingBindings.join(', ')}.`);
  }

  const ok = problems.length === 0;
  return {
    id: 'bindings.storage',
    label: 'Storage bindings (D1 & R2)',
    status: ok ? 'pass' : 'fail',
    required: true,
    detail: ok
      ? `D1 (${params.record.resources.databaseId}) and R2 (${params.record.resources.bucketName}) match recorded state.`
      : problems.join(' '),
  };
}

/**
 * Evaluates configuration and resource binding completeness on a deployed stage.
 */
export function evaluateConfigurationChecks(params: {
  readonly record: DeploymentRecord;
  readonly liveDatabaseIdMatch: boolean;
  readonly liveBucketMatch: boolean;
  readonly missingBindings: ReadonlyArray<string>;
}): ReadonlyArray<DoctorCheckResult> {
  const { record } = params;
  return [
    buildStorageCheck(params),
    {
      id: LOGIN_PROVIDER_CHECK_ID,
      label: 'Dashboard login provider',
      status: record.enabledProviders.length > 0 ? 'pass' : 'fail',
      required: true,
      detail:
        record.enabledProviders.length > 0
          ? `Configured provider(s): ${record.enabledProviders.join(', ')}.`
          : 'No login provider is configured yet; dashboard sign-in is disabled. Run ' +
            `\`${npxCommand(record.releaseVersion, `deploy --stage ${record.stage} --resume`)}\`.`,
    },
    {
      id: 'config.admin_bootstrap',
      label: 'First-admin bootstrap',
      status: record.onboarding.adminSeedConfigured ? 'pass' : 'warn',
      required: false,
      detail: record.onboarding.adminSeedConfigured
        ? `Admin seed configured (${record.settings.adminEmail ?? 'set'}).`
        : 'TARLANE_ADMIN_EMAIL is not set; ensure an administrator account already exists in D1.',
    },
    ...evaluateDownloadCountSettings(record),
  ];
}

/**
 * Warns about a stage saved with `ANALYTICS_API_TOKEN` but without the account ID it needs.
 */
function evaluateDownloadCountSettings(record: DeploymentRecord): ReadonlyArray<DoctorCheckResult> {
  if (
    !record.requiredSecrets.includes('ANALYTICS_API_TOKEN') ||
    record.settings.cloudflareAccountId !== undefined
  ) {
    return [];
  }

  return [
    {
      id: 'config.download_counts',
      label: 'npm download counts',
      status: 'warn',
      required: false,
      detail:
        'ANALYTICS_API_TOKEN is configured without cloudflareAccountId, so download counts are off. ' +
        'Set "cloudflareAccountId" in a --config file and run `tarlane configure`.',
    },
  ];
}

/**
 * Returns `true` when every required doctor check passed.
 */
export function allRequiredChecksPassed(checks: ReadonlyArray<DoctorCheckResult>): boolean {
  return checks.every((check) => !check.required || check.status === 'pass');
}

/**
 * Returns `true` when the missing dashboard login provider is the only required check that did not
 * pass, which is the expected state of a stage that hasn't finished onboarding.
 */
export function onlyLoginProviderPending(checks: ReadonlyArray<DoctorCheckResult>): boolean {
  const open = checks.filter((check) => check.required && check.status !== 'pass');
  return open.length > 0 && open.every((check) => check.id === LOGIN_PROVIDER_CHECK_ID);
}

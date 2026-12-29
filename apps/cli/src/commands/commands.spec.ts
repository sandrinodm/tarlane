import { describe, expect, it } from '@effect/vitest';
import { Effect, FileSystem, Layer, Path, Schema, Stdio, Terminal } from 'effect';
import { ChildProcessSpawner } from 'effect/process';

import type { MigrationStateEvidence } from '../policy/migrations.ts';
import type {
  BackupRecord,
  ConfigFileInput,
  DeploymentRecord,
  EffectiveSettings,
  ManifestMigration,
} from '../schemas.ts';
import type { TestConsoleOptions } from '../services/console.ts';
import type { StageInspectionResult } from '../services/engine.ts';
import type { LoadedRelease } from '../services/release.ts';

import { runTarlaneCli } from '../cli.ts';
import { CliOperatorError } from '../errors.ts';
import { DEFAULT_EFFECTIVE_SETTINGS } from '../schemas.ts';
import { CloudflareAuth } from '../services/auth.ts';
import { CloudflareOps } from '../services/cloudflare-ops.ts';
import { OperatorConsole } from '../services/console.ts';
import { ABSENT_STAGE_FINGERPRINT, DeploymentEngine } from '../services/engine.ts';
import { LocalFileStore } from '../services/local-files.ts';
import { HealthProber } from '../services/prober.ts';
import { ReleaseLoader } from '../services/release.ts';
import { TARLANE_LOGICAL_IDS } from '../stack/stack.ts';
import { runBackup } from './backup.ts';
import { runConfigure } from './configure.ts';
import { runDeploy } from './deploy.ts';
import { runDoctor } from './doctor.ts';
import { runRollback } from './rollback.ts';
import { runStatus } from './status.ts';
import { runUpgrade } from './upgrade.ts';

const ACCOUNT_A = '0123456789abcdef0123456789abcdef';
const ACCOUNT_B = 'fedcba9876543210fedcba9876543210';
const CANARY_GH_SECRET = 'CANARY_GH_SECRET_DO_NOT_LEAK_49102';
const CANARY_NPM_KEY = 'CANARY_NPM_SIGNING_KEY_DO_NOT_LEAK_88311';
const SHA_M1 = '1'.repeat(64);
const SHA_M2 = '2'.repeat(64);
const SHA_M3 = '3'.repeat(64);

const M1: ManifestMigration = {
  name: '20260505090502_initial.sql',
  sha256: SHA_M1,
  breakingForOlderCode: false,
  summary: 'initial schema',
};
const M2_BREAKING: ManifestMigration = {
  name: '20261028100000_workloads.sql',
  sha256: SHA_M2,
  breakingForOlderCode: true,
  summary: 'workloads migration dropping legacy tables',
};
const M3_ADDITIVE: ManifestMigration = {
  name: '20261212220000_publish_cleanup_indexes.sql',
  sha256: SHA_M3,
  breakingForOlderCode: false,
  summary: 'cleanup indexes',
};

function makeRelease(
  version: string,
  migrations: ReadonlyArray<ManifestMigration> = [M1],
): LoadedRelease {
  return {
    packageRoot: '/opt/tarlane-cli',
    manifest: {
      schemaVersion: 1,
      packageName: '@tarlane/cli',
      releaseVersion: version,
      compatibilityDate: '2026-12-03',
      minimumCompatibleVersion: '0.1.0',
      rollbackFloorVersion: '0.1.0',
      entrypoints: {
        npm: { path: 'artifacts/workers/npm/index.js', sha256: SHA_M1 },
        docker: { path: 'artifacts/workers/docker/index.js', sha256: SHA_M1 },
        webServer: { path: 'artifacts/workers/web/server/server.js', sha256: SHA_M1 },
        webAssetsDir: {
          path: 'artifacts/workers/web/client',
          fileCount: 3,
          manifestSha256: SHA_M1,
        },
      },
      migrationsDir: 'artifacts/migrations',
      migrations: [...migrations],
    },
    target: {
      mode: 'packaged',
      releaseVersion: version,
      manifestSchemaVersion: 1,
      migrationsDir: '/opt/tarlane-cli/artifacts/migrations',
      npmMain: '/opt/tarlane-cli/artifacts/workers/npm/index.js',
      dockerMain: '/opt/tarlane-cli/artifacts/workers/docker/index.js',
      webMain: '/opt/tarlane-cli/artifacts/workers/web/server/server.js',
      webAssetsDir: '/opt/tarlane-cli/artifacts/workers/web/client',
      migrations: migrations.map((m) => ({ name: m.name, sha256: m.sha256 })),
    },
  };
}

function makeInstalledRecord(overrides?: Partial<DeploymentRecord>): DeploymentRecord {
  return {
    schemaVersion: 1,
    stackName: 'Tarlane',
    stage: 'prod',
    accountId: ACCOUNT_A,
    releaseVersion: '0.1.0',
    manifestSchemaVersion: 1,
    resources: {
      databaseId: 'd1-prod-uuid',
      databaseName: 'tarlane-prod-registry',
      bucketName: 'tarlane-prod-artifacts',
      downloadsDataset: 'tarlane_npm_prod_0123456789abcdef',
      npmWorkerName: 'tarlane-prod-npm',
      npmVersionId: 'ver-npm-0.1.0',
      dockerWorkerName: 'tarlane-prod-docker',
      dockerVersionId: 'ver-docker-0.1.0',
      webWorkerName: 'tarlane-prod-web',
      webVersionId: 'ver-web-0.1.0',
    },
    urls: {
      web: 'https://tarlane.example.com',
      npmRegistry: 'https://npm.tarlane.example.com',
      dockerRegistry: 'https://docker.tarlane.example.com',
    },
    settings: {
      ...DEFAULT_EFFECTIVE_SETTINGS,
      webDomain: 'tarlane.example.com',
      npmDomain: 'npm.tarlane.example.com',
      dockerDomain: 'docker.tarlane.example.com',
      domainStage: 'prod',
      adminEmail: 'admin@example.com',
      githubClientId: 'gh-client-id',
      registryRequireAuth: false,
      dockerRequireAuth: true,
      dockerEnableDelete: true,
      privateNotFoundMode: 'reveal',
      sessionIdleLifetimeSeconds: 1800,
      sessionAbsoluteLifetimeSeconds: 14_400,
    },
    enabledProviders: ['github'],
    requiredSecrets: ['GITHUB_CLIENT_SECRET', 'NPM_SIGNING_PRIVATE_KEY'],
    migrations: [{ name: M1.name, sha256: M1.sha256 }],
    onboarding: {
      status: 'configured',
      domainMode: 'custom',
      adminSeedConfigured: true,
    },
    ...overrides,
  };
}

function healthyProber(options?: {
  readonly npmPrivate?: boolean;
  readonly dockerPrivate?: boolean;
  readonly failWeb?: boolean;
  readonly webFailuresBeforeSuccess?: number;
}) {
  const npmPrivate = options?.npmPrivate ?? true;
  const dockerPrivate = options?.dockerPrivate ?? true;
  let webFailuresLeft = options?.webFailuresBeforeSuccess ?? 0;
  return HealthProber.makeTest((url) => {
    if (url.endsWith('/login')) {
      const failing = options?.failWeb === true || webFailuresLeft > 0;
      webFailuresLeft -= 1;
      return {
        url,
        status: failing ? 500 : 200,
        headers: { 'content-type': 'text/html' },
        body: '<html>login</html>',
      };
    }
    if (url.endsWith('/-/ping')) {
      return npmPrivate
        ? {
            url,
            status: 401,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ code: 'E_AUTH_REQUIRED', error: 'auth required' }),
          }
        : {
            url,
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: '{"ok":true}',
          };
    }

    return dockerPrivate
      ? {
          url,
          status: 401,
          headers: {
            'www-authenticate':
              'Bearer realm="https://docker.example/v2/token",service="docker.example"',
          },
          body: '{}',
        }
      : { url, status: 200, headers: {}, body: '{}' };
  });
}

function makeCliPlatformTestLayer() {
  return Layer.mergeAll(
    FileSystem.layerNoop({}),
    Path.layer,
    Stdio.layerTest({}),
    Layer.succeed(
      Terminal.Terminal,
      Terminal.make({
        columns: Effect.succeed(100),
        rows: Effect.succeed(30),
        size: Effect.die('unused'),
        readInput: Effect.die('unused'),
        readLine: Effect.die('unused'),
        display: () => Effect.void,
      }),
    ),
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.die('unused')),
    ),
  );
}

function makeHarness(options?: {
  readonly release?: LoadedRelease;
  readonly initialStages?: Readonly<Record<string, StageInspectionResult>>;
  readonly stateStoreExists?: boolean;
  readonly stateStore?: Parameters<typeof DeploymentEngine.makeTest>[0]['stateStore'];
  readonly consoleOptions?: TestConsoleOptions;
  readonly configFiles?: Readonly<Record<string, ConfigFileInput>>;
  readonly backupRecords?: Readonly<Record<string, BackupRecord>>;
  readonly existingPaths?: ReadonlySet<string>;
  readonly failWrites?: boolean;
  readonly failWritePaths?: ReadonlySet<string>;
  readonly prober?: ReturnType<typeof healthyProber>;
  readonly cfOps?: ReturnType<typeof CloudflareOps.makeTest>;
  readonly authFail?: CliOperatorError;
  readonly planOverride?: Parameters<typeof DeploymentEngine.makeTest>[0]['planOverride'];
  readonly applyError?: CliOperatorError;
}) {
  const consoleCtrl = OperatorConsole.makeTest(options?.consoleOptions);
  const engineCtrl = DeploymentEngine.makeTest({
    initialStages: options?.initialStages,
    stateStoreExists: options?.stateStoreExists,
    stateStore: options?.stateStore,
    planOverride: options?.planOverride,
    applyError: options?.applyError,
  });
  const filesCtrl = LocalFileStore.makeTest({
    configFiles: options?.configFiles,
    backupRecords: options?.backupRecords,
    existingPaths: options?.existingPaths,
    failWrites: options?.failWrites,
    failWritePaths: options?.failWritePaths,
  });
  const cfOpsCtrl =
    options?.cfOps ??
    CloudflareOps.makeTest({
      appliedMigrations: () => {
        for (const inspected of engineCtrl.stages.values()) {
          if (inspected.kind === 'installed') {
            return inspected.record.migrations;
          }

          if (inspected.kind === 'incomplete' && inspected.partialRecord !== undefined) {
            return inspected.partialRecord.migrations;
          }
        }

        return [{ name: M1.name, sha256: M1.sha256 }];
      },
    });
  const proberCtrl = options?.prober ?? healthyProber();
  const authLayer = CloudflareAuth.layerTest(
    options?.authFail !== undefined ? { fail: options.authFail } : { accountId: ACCOUNT_A },
  );
  const releaseLayer = ReleaseLoader.layerTest(options?.release ?? makeRelease('0.1.0'));
  const layer = Layer.mergeAll(
    makeCliPlatformTestLayer(),
    consoleCtrl.layer,
    engineCtrl.layer,
    filesCtrl.layer,
    cfOpsCtrl.layer,
    proberCtrl.layer,
    authLayer,
    releaseLayer,
  );
  return {
    layer,
    consoleCtrl,
    engineCtrl,
    filesCtrl,
    cfOpsCtrl,
    proberCtrl,
    assertNoCanaryLeaks: (extraText = '') => {
      const combined = [
        ...consoleCtrl.stdout,
        ...consoleCtrl.stderr,
        ...filesCtrl.writes.map((w) => w.content),
        extraText,
      ].join('\n');
      expect(combined).not.toContain(CANARY_GH_SECRET);
      expect(combined).not.toContain(CANARY_NPM_KEY);
    },
  };
}

describe('deploy workflows', () => {
  it.effect(
    'completes initial custom-domain install with state-store bootstrap, callback output, and zero canary leaks',
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          stateStoreExists: false,
          configFiles: {
            'prod.json': {
              webDomain: 'tarlane.example.com',
              npmDomain: 'npm.tarlane.example.com',
              dockerDomain: 'docker.tarlane.example.com',
              domainStage: 'prod',
              adminEmail: 'admin@example.com',
              githubClientId: 'gh-id',
              enabledOptionalSecrets: ['NPM_SIGNING_PRIVATE_KEY'],
            },
          },
        });
        const result = yield* runDeploy({
          stage: 'prod',
          configFile: 'prod.json',
          nonInteractive: true,
          yes: true,
          env: {
            GITHUB_CLIENT_SECRET: CANARY_GH_SECRET,
            NPM_SIGNING_PRIVATE_KEY: CANARY_NPM_KEY,
          },
        }).pipe(Effect.provide(harness.layer));
        expect(result.applied).toBe(true);
        expect(result.ready).toBe(true);
        expect(harness.engineCtrl.bootstrapCalls).toEqual([ACCOUNT_A]);
        expect(harness.engineCtrl.appliedRuns).toHaveLength(1);
        expect(harness.consoleCtrl.stdout.join('\n')).toContain(
          'https://tarlane.example.com/api/auth/github/callback',
        );
        harness.assertNoCanaryLeaks(
          yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(result.record),
        );
      }),
  );

  it.effect(
    'handles two-step workers.dev onboarding and refuses to claim readiness until resumed with a login provider',
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          configFiles: {
            'phase1.json': { adminEmail: 'admin@example.com' },
            'phase2.json': { githubClientId: 'gh-workers-dev' },
          },
        });
        const step1 = yield* runDeploy({
          stage: 'prod',
          configFile: 'phase1.json',
          nonInteractive: true,
          yes: true,
          env: {},
        }).pipe(Effect.provide(harness.layer));
        expect(step1.applied).toBe(true);
        expect(step1.ready).toBe(false);
        expect(step1.record?.onboarding.status).toBe('pending_provider');
        expect(step1.record?.urls.web).toContain('workers.dev');
        expect(harness.consoleCtrl.stdout.join('\n')).toContain('NOT YET READY');
        expect(harness.consoleCtrl.stdout.join('\n')).toContain('/api/auth/github/callback');

        const step2 = yield* runDeploy({
          stage: 'prod',
          configFile: 'phase2.json',
          resume: true,
          nonInteractive: true,
          yes: true,
          env: { GITHUB_CLIENT_SECRET: CANARY_GH_SECRET },
        }).pipe(Effect.provide(harness.layer));
        expect(step2.applied).toBe(true);
        expect(step2.ready).toBe(true);
        expect(step2.record?.onboarding.status).toBe('configured');
        expect(step2.record?.settings.adminEmail).toBe('admin@example.com');
        harness.assertNoCanaryLeaks(
          yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(step2.record),
        );
      }),
  );

  it.effect('fails incomplete non-interactive deploy before any persistent operation', () =>
    Effect.gen(function* () {
      const harness = makeHarness({ stateStoreExists: false });
      const err = yield* Effect.flip(
        runDeploy({ stage: 'prod', nonInteractive: true, yes: true, env: {} }).pipe(
          Effect.provide(harness.layer),
        ),
      );
      expect(err.reason).toBe('validation_failed');
      expect(harness.engineCtrl.bootstrapCalls).toHaveLength(0);
      expect(harness.engineCtrl.appliedRuns).toHaveLength(0);
    }),
  );

  it.effect('supports dry-run and interactive cancellation with zero writes', () =>
    Effect.gen(function* () {
      const dryHarness = makeHarness({
        stateStoreExists: false,
        configFiles: { 'p.json': { adminEmail: 'admin@example.com' } },
      });
      const dryRes = yield* runDeploy({
        stage: 'prod',
        configFile: 'p.json',
        dryRun: true,
        nonInteractive: true,
        env: {},
      }).pipe(Effect.provide(dryHarness.layer));
      expect(dryRes.applied).toBe(false);
      expect(dryHarness.engineCtrl.bootstrapCalls).toHaveLength(0);
      expect(dryHarness.engineCtrl.appliedRuns).toHaveLength(0);

      const cancelHarness = makeHarness({
        consoleOptions: { interactive: true, confirmAnswers: [false] },
        configFiles: { 'p.json': { adminEmail: 'admin@example.com' } },
      });
      const cancelErr = yield* Effect.flip(
        runDeploy({ stage: 'prod', configFile: 'p.json', env: {} }).pipe(
          Effect.provide(cancelHarness.layer),
        ),
      );
      expect(cancelErr.reason).toBe('cancelled');
      expect(cancelHarness.engineCtrl.appliedRuns).toHaveLength(0);
    }),
  );
});

describe('status and doctor workflows', () => {
  it.effect(
    'distinguishes not_installed, incomplete, unknown_release, unsupported_manifest, auth_failed, and installed without bootstrapping',
    () =>
      Effect.gen(function* () {
        const cases: ReadonlyArray<{
          readonly stageState: StageInspectionResult;
          readonly expectedReason: string;
        }> = [
          {
            stageState: {
              kind: 'not_installed',
              stateStoreExists: false,
              stateFingerprint: ABSENT_STAGE_FINGERPRINT,
            },
            expectedReason: 'state_not_found',
          },
          {
            stageState: {
              kind: 'incomplete',
              stateStoreExists: true,
              presentResources: ['Registry'],
              missingResources: ['Web'],
              detail: 'interrupted deploy',
              stateFingerprint: 'fp-inc',
            },
            expectedReason: 'state_incomplete',
          },
          {
            stageState: {
              kind: 'unsupported_manifest',
              stateStoreExists: true,
              schemaVersion: 99,
              stateFingerprint: 'fp-unsupported',
            },
            expectedReason: 'state_unsupported_manifest',
          },
          {
            stageState: {
              kind: 'unknown_release',
              stateFingerprint: 'fp-unknown',
              stateStoreExists: true,
              releaseVersion: 'dev-snapshot',
            },
            expectedReason: 'state_unknown_release',
          },
        ];
        for (const testCase of cases) {
          const harness = makeHarness({
            stateStoreExists: testCase.stageState.stateStoreExists,
            initialStages: { prod: testCase.stageState },
          });
          const err = yield* Effect.flip(
            runStatus({ stage: 'prod' }).pipe(Effect.provide(harness.layer)),
          );
          expect(err.reason).toBe(testCase.expectedReason);
          expect(harness.engineCtrl.bootstrapCalls).toHaveLength(0);
        }

        const authHarness = makeHarness({
          authFail: new CliOperatorError({ reason: 'auth_failed', message: 'Not logged in' }),
        });
        const authErr = yield* Effect.flip(
          runStatus({ stage: 'prod' }).pipe(Effect.provide(authHarness.layer)),
        );
        expect(authErr.reason).toBe('auth_failed');

        const installedHarness = makeHarness({
          initialStages: {
            prod: {
              kind: 'installed',
              stateStoreExists: true,
              record: makeInstalledRecord(),
              stateFingerprint: 'fp-1',
            },
          },
        });
        const ok = yield* runStatus({ stage: 'prod', json: true }).pipe(
          Effect.provide(installedHarness.layer),
        );
        expect(ok.kind).toBe('installed');
        expect(installedHarness.engineCtrl.bootstrapCalls).toHaveLength(0);
      }),
  );

  it.effect(
    'verifies doctor checks against actual endpoint contracts and fails on probe failure',
    () =>
      Effect.gen(function* () {
        const record = makeInstalledRecord();
        const okHarness = makeHarness({
          initialStages: {
            prod: { kind: 'installed', stateStoreExists: true, record, stateFingerprint: 'fp-1' },
          },
          prober: healthyProber({ npmPrivate: false, dockerPrivate: true }),
        });
        const checks = yield* runDoctor({ stage: 'prod' }).pipe(Effect.provide(okHarness.layer));
        expect(checks.every((c) => !c.required || c.status === 'pass')).toBe(true);
        expect(okHarness.consoleCtrl.stdout.join('\n')).toContain('NOT an end-to-end');

        const badHarness = makeHarness({
          initialStages: {
            prod: { kind: 'installed', stateStoreExists: true, record, stateFingerprint: 'fp-1' },
          },
          prober: healthyProber({ npmPrivate: false, dockerPrivate: true, failWeb: true }),
        });
        const failErr = yield* Effect.flip(
          runDoctor({ stage: 'prod' }).pipe(Effect.provide(badHarness.layer)),
        );
        expect(failErr.reason).toBe('probe_failed');
      }),
  );
});

describe('configure workflows', () => {
  it.effect(
    'preserves unedited non-default settings and granted secrets, calls out hostname impacts, and refuses accidental secret omission',
    () =>
      Effect.gen(function* () {
        const installed = makeInstalledRecord();
        const harness = makeHarness({
          initialStages: {
            prod: {
              kind: 'installed',
              stateStoreExists: true,
              record: installed,
              stateFingerprint: 'fp-1',
            },
          },
          prober: healthyProber({ npmPrivate: false, dockerPrivate: true }),
        });
        // Missing NPM_SIGNING_PRIVATE_KEY on cold machine must fail BEFORE planning.
        const missingSecretErr = yield* Effect.flip(
          runConfigure({
            stage: 'prod',
            edits: { logLevel: 'debug' },
            nonInteractive: true,
            yes: true,
            env: { GITHUB_CLIENT_SECRET: CANARY_GH_SECRET },
          }).pipe(Effect.provide(harness.layer)),
        );
        expect(missingSecretErr.reason).toBe('secret_missing');
        expect(missingSecretErr.message).toContain('NPM_SIGNING_PRIVATE_KEY');
        expect(harness.engineCtrl.appliedRuns).toHaveLength(0);

        // Resupplying both secrets updates npmDomain while preserving all non-default settings.
        const res = yield* runConfigure({
          stage: 'prod',
          edits: {
            npmDomain: 'npm-v2.tarlane.example.com',
            webDomain: 'dash-v2.tarlane.example.com',
          },
          nonInteractive: true,
          yes: true,
          env: {
            GITHUB_CLIENT_SECRET: CANARY_GH_SECRET,
            NPM_SIGNING_PRIVATE_KEY: CANARY_NPM_KEY,
          },
        }).pipe(Effect.provide(harness.layer));
        expect(res.applied).toBe(true);
        expect(res.record?.settings.registryRequireAuth).toBe(false);
        expect(res.record?.settings.dockerEnableDelete).toBe(true);
        expect(res.record?.settings.privateNotFoundMode).toBe('reveal');
        expect(res.record?.settings.sessionIdleLifetimeSeconds).toBe(1800);
        expect(res.record?.requiredSecrets).toEqual([
          'GITHUB_CLIENT_SECRET',
          'NPM_SIGNING_PRIVATE_KEY',
        ]);
        expect(res.impactNotices.some((n) => n.includes('OIDC audience'))).toBe(true);
        expect(res.impactNotices.some((n) => n.includes('callback URLs'))).toBe(true);
        harness.assertNoCanaryLeaks(
          yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(res.record),
        );
      }),
  );
});

describe('upgrade, backup, and rollback workflows', () => {
  it.effect(
    'runs dry-run with zero writes, enforces maintenance acknowledgement on breaking migrations, blocks storage replacement even with --yes, and reports partial failure independently',
    () =>
      Effect.gen(function* () {
        const installed = makeInstalledRecord();
        const v2Release = makeRelease('0.2.0', [M1, M2_BREAKING, M3_ADDITIVE]);
        // 1. Dry-run performs zero writes and zero checkpoints.
        const dryHarness = makeHarness({
          release: v2Release,
          initialStages: {
            prod: {
              kind: 'installed',
              stateStoreExists: true,
              record: installed,
              stateFingerprint: 'fp-1',
            },
          },
        });
        const dryResult = yield* runUpgrade({
          stage: 'prod',
          dryRun: true,
          nonInteractive: true,
          env: { GITHUB_CLIENT_SECRET: CANARY_GH_SECRET, NPM_SIGNING_PRIVATE_KEY: CANARY_NPM_KEY },
        }).pipe(Effect.provide(dryHarness.layer));
        expect(dryResult.applied).toBe(false);
        expect(dryResult.risk).toBe('breaking_maintenance_required');
        expect(dryResult.pendingMigrations).toEqual([M2_BREAKING.name, M3_ADDITIVE.name]);
        expect(dryHarness.engineCtrl.appliedRuns).toHaveLength(0);
        expect(dryHarness.filesCtrl.writes).toHaveLength(0);

        // 2. Breaking migration blocked even with --yes when --acknowledge-maintenance is omitted.
        const unackErr = yield* Effect.flip(
          runUpgrade({
            stage: 'prod',
            yes: true,
            nonInteractive: true,
            env: {
              GITHUB_CLIENT_SECRET: CANARY_GH_SECRET,
              NPM_SIGNING_PRIVATE_KEY: CANARY_NPM_KEY,
            },
          }).pipe(Effect.provide(dryHarness.layer)),
        );
        expect(unackErr.reason).toBe('upgrade_blocked');
        expect(dryHarness.engineCtrl.appliedRuns).toHaveLength(0);

        // 3. Storage replacement blocked even with --yes and --acknowledge-maintenance.
        const unsafePlanHarness = makeHarness({
          release: v2Release,
          initialStages: {
            prod: {
              kind: 'installed',
              stateStoreExists: true,
              record: installed,
              stateFingerprint: 'fp-1',
            },
          },
          planOverride: () => ({
            stackName: 'Tarlane',
            stage: 'prod',
            summary: {
              create: 0,
              update: 0,
              adopted: 0,
              replace: 1,
              delete: 0,
              orphaned: 0,
              run: 0,
              noop: 6,
            },
            resources: [
              {
                logicalId: TARLANE_LOGICAL_IDS.database,
                resourceType: 'Cloudflare.D1Database',
                action: 'replace',
              },
            ],
            stateFingerprint: 'fp-1',
          }),
        });
        const blockedStorage = yield* Effect.flip(
          runUpgrade({
            stage: 'prod',
            yes: true,
            acknowledgeMaintenance: true,
            nonInteractive: true,
            env: {
              GITHUB_CLIENT_SECRET: CANARY_GH_SECRET,
              NPM_SIGNING_PRIVATE_KEY: CANARY_NPM_KEY,
            },
          }).pipe(Effect.provide(unsafePlanHarness.layer)),
        );
        expect(blockedStorage.reason).toBe('safety_blocked');
        expect(unsafePlanHarness.engineCtrl.appliedRuns).toHaveLength(0);

        // 4. Partial failure: checkpoint succeeds, apply succeeds, post-upgrade doctor fails -> preserves checkpoint & distinguishes applied from healthy.
        const partialHarness = makeHarness({
          release: v2Release,
          initialStages: {
            prod: {
              kind: 'installed',
              stateStoreExists: true,
              record: installed,
              stateFingerprint: 'fp-1',
            },
          },
          prober: healthyProber({ npmPrivate: false, dockerPrivate: true, failWeb: true }),
        });
        const partialErr = yield* Effect.flip(
          runUpgrade({
            stage: 'prod',
            yes: true,
            acknowledgeMaintenance: true,
            nonInteractive: true,
            checkpointOut: 'pre-upgrade.json',
            env: {
              GITHUB_CLIENT_SECRET: CANARY_GH_SECRET,
              NPM_SIGNING_PRIVATE_KEY: CANARY_NPM_KEY,
            },
          }).pipe(Effect.provide(partialHarness.layer)),
        );
        expect(partialErr.reason).toBe('probe_failed');
        expect(partialErr.message).toContain('APPLIED');
        expect(partialErr.guidance).toContain('pre-upgrade.json');
        expect(partialHarness.filesCtrl.writes.some((w) => w.path === 'pre-upgrade.json')).toBe(
          true,
        );
        partialHarness.assertNoCanaryLeaks(partialErr.message);
      }),
  );

  it.effect(
    'captures backup with D1 bookmark, 3 Worker versions, D1 SQL export and R2 inventory, and refuses overwrite or partial success',
    () =>
      Effect.gen(function* () {
        const installed = makeInstalledRecord();
        const harness = makeHarness({
          initialStages: {
            prod: {
              kind: 'installed',
              stateStoreExists: true,
              record: installed,
              stateFingerprint: 'fp-1',
            },
          },
        });
        const saved = yield* runBackup({
          stage: 'prod',
          out: 'backup-prod.json',
          exportD1: true,
          inventoryR2: true,
        }).pipe(Effect.provide(harness.layer));
        expect(saved.backup.workerVersions).toEqual({
          npm: 'ver-npm-0001',
          docker: 'ver-docker-0001',
          web: 'ver-web-0001',
        });
        expect(saved.backup.d1Export?.file).toBe('backup-prod.d1.sql');
        expect(saved.backup.r2Inventory?.objectCount).toBe(2);
        expect(saved.backup.limitations.join('\n')).toContain('does NOT back up R2');

        // Overwrite attempt must fail.
        const overwriteErr = yield* Effect.flip(
          runBackup({ stage: 'prod', out: 'backup-prod.json' }).pipe(Effect.provide(harness.layer)),
        );
        expect(overwriteErr.reason).toBe('backup_failed');

        // Partial failure (e.g. D1 export error) must fail cleanly without writing the final record.
        const partialFailHarness = makeHarness({
          initialStages: {
            prod: {
              kind: 'installed',
              stateStoreExists: true,
              record: installed,
              stateFingerprint: 'fp-1',
            },
          },
          cfOps: CloudflareOps.makeTest({
            exportSql: new CliOperatorError({
              reason: 'backup_failed',
              message: 'D1 export timeout',
            }),
          }),
        });
        const exportFail = yield* Effect.flip(
          runBackup({ stage: 'prod', out: 'fail-backup.json', exportD1: true }).pipe(
            Effect.provide(partialFailHarness.layer),
          ),
        );
        expect(exportFail.reason).toBe('backup_failed');
        expect(partialFailHarness.filesCtrl.writes).toHaveLength(0);
      }),
  );

  it.effect(
    'executes verified compatible rollback and blocks rollback across breaking migrations or mismatched account/storage',
    () =>
      Effect.gen(function* () {
        const recordV1: BackupRecord = {
          schemaVersion: 1,
          kind: 'checkpoint',
          createdAt: '2026-12-27T07:00:00.000Z',
          accountId: ACCOUNT_A,
          stackName: 'Tarlane',
          stage: 'prod',
          releaseVersion: '0.1.0',
          resources: {
            databaseId: 'd1-prod-uuid',
            databaseName: 'tarlane-prod-registry',
            bucketName: 'tarlane-prod-artifacts',
            downloadsDataset: 'tarlane_npm_prod_0123456789abcdef',
            npmWorkerName: 'tarlane-prod-npm',
            dockerWorkerName: 'tarlane-prod-docker',
            webWorkerName: 'tarlane-prod-web',
          },
          workerVersions: { npm: 'v1-n', docker: 'v1-d', web: 'v1-w' },
          d1Bookmark: {
            bookmark: 'bm-1',
            capturedAt: '2026-12-27T07:00:00.000Z',
            retentionNotice: 'time-limited',
          },
          migrations: [{ name: M1.name, sha256: M1.sha256 }],
          limitations: ['limit'],
        };
        // 1. Crossed breaking migration blocks rollback with zero writes.
        const breakingHarness = makeHarness({
          release: makeRelease('0.1.0', [M1]),
          initialStages: {
            prod: {
              kind: 'installed',
              stateStoreExists: true,
              record: makeInstalledRecord({
                releaseVersion: '0.2.0',
                migrations: [
                  { name: M1.name, sha256: M1.sha256 },
                  { name: M2_BREAKING.name, sha256: M2_BREAKING.sha256 },
                ],
              }),
              stateFingerprint: 'fp-2',
            },
          },
          backupRecords: { 'cp.json': recordV1 },
        });
        const blockedRollback = yield* Effect.flip(
          runRollback({
            stage: 'prod',
            recordPath: 'cp.json',
            yes: true,
            nonInteractive: true,
            env: {
              GITHUB_CLIENT_SECRET: CANARY_GH_SECRET,
              NPM_SIGNING_PRIVATE_KEY: CANARY_NPM_KEY,
            },
          }).pipe(Effect.provide(breakingHarness.layer)),
        );
        expect(blockedRollback.reason).toBe('rollback_blocked');
        expect(blockedRollback.guidance).toContain('repairing forward');
        expect(breakingHarness.engineCtrl.appliedRuns).toHaveLength(0);

        // 2. Account mismatch blocks rollback.
        const wrongAccountHarness = makeHarness({
          release: makeRelease('0.1.0', [M1]),
          initialStages: {
            prod: {
              kind: 'installed',
              stateStoreExists: true,
              record: makeInstalledRecord({ releaseVersion: '0.1.1' }),
              stateFingerprint: 'fp-2',
            },
          },
          backupRecords: { 'wrong-acct.json': { ...recordV1, accountId: ACCOUNT_B } },
        });
        const acctErr = yield* Effect.flip(
          runRollback({
            stage: 'prod',
            recordPath: 'wrong-acct.json',
            yes: true,
            nonInteractive: true,
          }).pipe(Effect.provide(wrongAccountHarness.layer)),
        );
        expect(acctErr.reason).toBe('rollback_blocked');

        // 3. Compatible rollback (0.1.1 -> 0.1.0, same schema) applies through DeploymentEngine and verifies healthy.
        const okHarness = makeHarness({
          release: makeRelease('0.1.0', [M1]),
          initialStages: {
            prod: {
              kind: 'installed',
              stateStoreExists: true,
              record: makeInstalledRecord({ releaseVersion: '0.1.1' }),
              stateFingerprint: 'fp-2',
            },
          },
          backupRecords: { 'cp.json': recordV1 },
          prober: healthyProber({ npmPrivate: false, dockerPrivate: true }),
        });
        const rolledBack = yield* runRollback({
          stage: 'prod',
          recordPath: 'cp.json',
          yes: true,
          nonInteractive: true,
          env: { GITHUB_CLIENT_SECRET: CANARY_GH_SECRET, NPM_SIGNING_PRIVATE_KEY: CANARY_NPM_KEY },
        }).pipe(Effect.provide(okHarness.layer));
        expect(rolledBack.applied).toBe(true);
        expect(rolledBack.healthy).toBe(true);
        expect(rolledBack.toVersion).toBe('0.1.0');
        expect(rolledBack.checkpointPath).toBeDefined();
        expect(okHarness.filesCtrl.writes).toHaveLength(1);
        okHarness.assertNoCanaryLeaks();
      }),
  );
});

describe('effect/cli command parsing and edge scenarios', () => {
  it.effect(
    'completes interactive first-run wizard with masked secret prompt and zero canary leaks',
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          consoleOptions: {
            interactive: true,
            selectAnswers: ['custom', 'github'],
            textAnswers: [
              'dash.wiz.example.com',
              'npm.wiz.example.com',
              'docker.wiz.example.com',
              'owner@wiz.example.com',
              'gh-wiz-client',
            ],
            secretAnswers: [CANARY_GH_SECRET],
            confirmAnswers: [true],
          },
        });
        const res = yield* runDeploy({ stage: 'prod', env: {} }).pipe(
          Effect.provide(harness.layer),
        );
        expect(res.applied).toBe(true);
        expect(res.ready).toBe(true);
        expect(res.record?.settings.webDomain).toBe('dash.wiz.example.com');
        expect(res.record?.enabledProviders).toEqual(['github']);
        harness.assertNoCanaryLeaks(
          yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(res.record),
        );
      }),
  );

  it.effect(
    'supports safe same-version rerun after interrupted deployment and cold-machine upgrade secret resupply',
    () =>
      Effect.gen(function* () {
        const installed = makeInstalledRecord({ releaseVersion: '0.1.0' });
        const interruptedHarness = makeHarness({
          release: makeRelease('0.1.0', [M1]),
          initialStages: {
            prod: {
              kind: 'incomplete',
              stateStoreExists: true,
              presentResources: ['Registry', 'Artifacts', 'NpmRegistry'],
              missingResources: ['Web'],
              detail: 'Interrupted deploy on Web',
              stateFingerprint: 'fp-interrupted',
              partialRecord: installed,
            },
          },
          prober: healthyProber({ npmPrivate: false, dockerPrivate: true }),
        });
        const recovered = yield* runUpgrade({
          stage: 'prod',
          yes: true,
          nonInteractive: true,
          env: { GITHUB_CLIENT_SECRET: CANARY_GH_SECRET, NPM_SIGNING_PRIVATE_KEY: CANARY_NPM_KEY },
        }).pipe(Effect.provide(interruptedHarness.layer));
        expect(recovered.applied).toBe(true);
        expect(recovered.healthy).toBe(true);
        expect(recovered.fromVersion).toBe('0.1.0');
        expect(recovered.toVersion).toBe('0.1.0');

        // Cold-machine upgrade: missing secret fails BEFORE planning; resupplying succeeds and preserves settings.
        const coldHarness = makeHarness({
          release: makeRelease('0.1.1', [M1, M3_ADDITIVE]),
          initialStages: {
            prod: {
              kind: 'installed',
              stateStoreExists: true,
              record: installed,
              stateFingerprint: 'fp-1',
            },
          },
          prober: healthyProber({ npmPrivate: false, dockerPrivate: true }),
        });
        const missingErr = yield* Effect.flip(
          runUpgrade({ stage: 'prod', yes: true, nonInteractive: true, env: {} }).pipe(
            Effect.provide(coldHarness.layer),
          ),
        );
        expect(missingErr.reason).toBe('secret_missing');
        expect(coldHarness.engineCtrl.appliedRuns).toHaveLength(0);

        const upgraded = yield* runUpgrade({
          stage: 'prod',
          yes: true,
          nonInteractive: true,
          env: { GITHUB_CLIENT_SECRET: CANARY_GH_SECRET, NPM_SIGNING_PRIVATE_KEY: CANARY_NPM_KEY },
        }).pipe(Effect.provide(coldHarness.layer));
        expect(upgraded.applied).toBe(true);
        expect(upgraded.healthy).toBe(true);
        expect(upgraded.record?.settings.registryRequireAuth).toBe(false);
        expect(upgraded.record?.settings.dockerEnableDelete).toBe(true);
        coldHarness.assertNoCanaryLeaks(
          yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(upgraded.record),
        );
      }),
  );

  it.effect(
    'blocks upgrade on missing state and blocks configure when packaged version disagrees with installed release',
    () =>
      Effect.gen(function* () {
        const emptyHarness = makeHarness({ stateStoreExists: true });
        const missingStateErr = yield* Effect.flip(
          runUpgrade({ stage: 'prod', yes: true, nonInteractive: true }).pipe(
            Effect.provide(emptyHarness.layer),
          ),
        );
        expect(missingStateErr.reason).toBe('state_not_found');

        const mismatchHarness = makeHarness({
          release: makeRelease('0.2.0', [M1]),
          initialStages: {
            prod: {
              kind: 'installed',
              stateStoreExists: true,
              record: makeInstalledRecord({ releaseVersion: '0.1.0' }),
              stateFingerprint: 'fp-1',
            },
          },
        });
        const versionErr = yield* Effect.flip(
          runConfigure({
            stage: 'prod',
            edits: { logLevel: 'debug' },
            nonInteractive: true,
            yes: true,
          }).pipe(Effect.provide(mismatchHarness.layer)),
        );
        expect(versionErr.reason).toBe('upgrade_blocked');
        expect(versionErr.guidance).toContain('@tarlane/cli@0.1.0');
      }),
  );

  it.effect('parses subcommands and flags and rejects forbidden secret flags in argv', () =>
    Effect.gen(function* () {
      const installed = makeInstalledRecord();
      const harness = makeHarness({
        initialStages: {
          prod: {
            kind: 'installed',
            stateStoreExists: true,
            record: installed,
            stateFingerprint: 'fp-1',
          },
        },
        prober: healthyProber({ npmPrivate: false, dockerPrivate: true }),
      });
      yield* runTarlaneCli(['status', '--stage', 'prod', '--json']).pipe(
        Effect.provide(harness.layer),
      );
      expect(harness.consoleCtrl.stdout.join('\n')).toContain('"releaseVersion": "0.1.0"');

      const secretArgErr = yield* Effect.flip(
        runTarlaneCli(['deploy', '--github-client-secret=canary']).pipe(
          Effect.provide(harness.layer),
        ),
      );
      expect(secretArgErr).toBeInstanceOf(CliOperatorError);
      expect(harness.consoleCtrl.stderr.join('\n')).toContain('secret_in_argv');
    }),
  );

  it.effect(
    'blocks empty config fresh deploy, non-private pending onboarding, and incomplete deploy without --resume or tracked record',
    () =>
      Effect.gen(function* () {
        // 1. Empty config {} with --yes must fail before bootstrap.
        const emptyCfgHarness = makeHarness({
          stateStoreExists: false,
          configFiles: { 'empty.json': {} },
        });
        const emptyErr = yield* Effect.flip(
          runDeploy({
            stage: 'prod',
            configFile: 'empty.json',
            nonInteractive: true,
            yes: true,
            env: {},
          }).pipe(Effect.provide(emptyCfgHarness.layer)),
        );
        expect(emptyErr.reason).toBe('validation_failed');
        expect(emptyCfgHarness.engineCtrl.bootstrapCalls).toHaveLength(0);
        expect(emptyCfgHarness.engineCtrl.appliedRuns).toHaveLength(0);

        // 2. Pending onboarding (no login provider) must stay private.
        const publicPendingHarness = makeHarness({
          stateStoreExists: false,
          configFiles: {
            'public-pending.json': {
              adminEmail: 'admin@example.org',
              registryRequireAuth: false,
            },
          },
        });
        const publicErr = yield* Effect.flip(
          runDeploy({
            stage: 'prod',
            configFile: 'public-pending.json',
            nonInteractive: true,
            yes: true,
            env: {},
          }).pipe(Effect.provide(publicPendingHarness.layer)),
        );
        expect(publicErr.reason).toBe('validation_failed');
        expect(publicPendingHarness.engineCtrl.bootstrapCalls).toHaveLength(0);

        // 3. Incomplete missing-output stage without --resume is refused with zero writes.
        const incompleteNoOutput: StageInspectionResult = {
          kind: 'incomplete',
          stateStoreExists: true,
          presentResources: ['Registry'],
          missingResources: ['Web'],
          detail: 'missing stack output',
          stateFingerprint: 'fp-inc-no-output',
        };
        const incHarness = makeHarness({
          initialStages: { prod: incompleteNoOutput },
          configFiles: { 'admin.json': { adminEmail: 'admin@example.org' } },
        });
        const noResumeErr = yield* Effect.flip(
          runDeploy({
            stage: 'prod',
            configFile: 'admin.json',
            nonInteractive: true,
            yes: true,
            env: {},
          }).pipe(Effect.provide(incHarness.layer)),
        );
        expect(noResumeErr.reason).toBe('state_incomplete');
        expect(incHarness.engineCtrl.appliedRuns).toHaveLength(0);

        // 4. Incomplete missing-output stage WITH --resume still fails closed (no safe tracked recovery record).
        const resumeNoRecordErr = yield* Effect.flip(
          runDeploy({
            stage: 'prod',
            configFile: 'admin.json',
            resume: true,
            nonInteractive: true,
            yes: true,
            env: {},
          }).pipe(Effect.provide(incHarness.layer)),
        );
        expect(resumeNoRecordErr.reason).toBe('state_incomplete');
        expect(incHarness.engineCtrl.appliedRuns).toHaveLength(0);
      }),
  );

  it.effect(
    'blocks account/stage mismatch, config conflicts, tampered migration hashes, live D1 drift, ambient unrequested secrets, and mid-review concurrent state changes',
    () =>
      Effect.gen(function* () {
        // 1. Installed record with mismatched accountId or stage must refuse upgrade/configure.
        const wrongAccountRecord = makeInstalledRecord({ accountId: ACCOUNT_B });
        const wrongAccountHarness = makeHarness({
          release: makeRelease('0.1.1', [M1, M3_ADDITIVE]),
          initialStages: {
            prod: {
              kind: 'installed',
              stateStoreExists: true,
              record: wrongAccountRecord,
              stateFingerprint: 'fp-acct-b',
            },
          },
        });
        const acctMismatch = yield* Effect.flip(
          runUpgrade({
            stage: 'prod',
            nonInteractive: true,
            yes: true,
            env: {
              GITHUB_CLIENT_SECRET: CANARY_GH_SECRET,
              NPM_SIGNING_PRIVATE_KEY: CANARY_NPM_KEY,
            },
          }).pipe(Effect.provide(wrongAccountHarness.layer)),
        );
        expect(acctMismatch.reason).toBe('account_mismatch');
        expect(wrongAccountHarness.engineCtrl.appliedRuns).toHaveLength(0);

        const wrongStageRecord = makeInstalledRecord({ stage: 'other' });
        const wrongStageHarness = makeHarness({
          release: makeRelease('0.1.1', [M1, M3_ADDITIVE]),
          initialStages: {
            prod: {
              kind: 'installed',
              stateStoreExists: true,
              record: wrongStageRecord,
              stateFingerprint: 'fp-other',
            },
          },
        });
        const stageMismatch = yield* Effect.flip(
          runUpgrade({
            stage: 'prod',
            nonInteractive: true,
            yes: true,
            env: {
              GITHUB_CLIENT_SECRET: CANARY_GH_SECRET,
              NPM_SIGNING_PRIVATE_KEY: CANARY_NPM_KEY,
            },
          }).pipe(Effect.provide(wrongStageHarness.layer)),
        );
        expect(stageMismatch.reason).toBe('invalid_target');
        expect(wrongStageHarness.engineCtrl.appliedRuns).toHaveLength(0);

        // 2. Ambient NPM_SIGNING_PRIVATE_KEY must NOT be supplied when only GITHUB_CLIENT_SECRET is enabled.
        const githubOnlyRecord = makeInstalledRecord({
          requiredSecrets: ['GITHUB_CLIENT_SECRET'],
        });
        const ambientSecretHarness = makeHarness({
          release: makeRelease('0.1.1', [M1, M3_ADDITIVE]),
          initialStages: {
            prod: {
              kind: 'installed',
              stateStoreExists: true,
              record: githubOnlyRecord,
              stateFingerprint: 'fp-gh-only',
            },
          },
          prober: healthyProber({ npmPrivate: false, dockerPrivate: true }),
        });
        const ghOnlyUpgrade = yield* runUpgrade({
          stage: 'prod',
          nonInteractive: true,
          yes: true,
          env: {
            GITHUB_CLIENT_SECRET: CANARY_GH_SECRET,
            NPM_SIGNING_PRIVATE_KEY: CANARY_NPM_KEY,
          },
        }).pipe(Effect.provide(ambientSecretHarness.layer));
        expect(ghOnlyUpgrade.applied).toBe(true);
        expect(ambientSecretHarness.engineCtrl.appliedRuns[0]?.secretNames).toEqual([
          'GITHUB_CLIENT_SECRET',
        ]);

        // 3. Configure file targeting stage 'staging' when --stage is 'prod' must fail with zero writes.
        const cfgConflictHarness = makeHarness({
          initialStages: {
            prod: {
              kind: 'installed',
              stateStoreExists: true,
              record: makeInstalledRecord(),
              stateFingerprint: 'fp-1',
            },
          },
          configFiles: {
            'staging.json': { stage: 'staging', dockerEnableDelete: true },
            'wrong-acct-setting.json': { cloudflareAccountId: ACCOUNT_B },
          },
        });
        const stageFileConflict = yield* Effect.flip(
          runConfigure({
            stage: 'prod',
            configFile: 'staging.json',
            nonInteractive: true,
            yes: true,
            env: {
              GITHUB_CLIENT_SECRET: CANARY_GH_SECRET,
              NPM_SIGNING_PRIVATE_KEY: CANARY_NPM_KEY,
            },
          }).pipe(Effect.provide(cfgConflictHarness.layer)),
        );
        expect(stageFileConflict.reason).toBe('invalid_target');
        expect(cfgConflictHarness.engineCtrl.appliedRuns).toHaveLength(0);

        const settingAccountConflict = yield* Effect.flip(
          runConfigure({
            stage: 'prod',
            configFile: 'wrong-acct-setting.json',
            nonInteractive: true,
            yes: true,
            env: {
              GITHUB_CLIENT_SECRET: CANARY_GH_SECRET,
              NPM_SIGNING_PRIVATE_KEY: CANARY_NPM_KEY,
            },
          }).pipe(Effect.provide(cfgConflictHarness.layer)),
        );
        expect(settingAccountConflict.reason).toBe('account_mismatch');
        expect(cfgConflictHarness.engineCtrl.appliedRuns).toHaveLength(0);

        // 4. Tampered migration hash (M1 with SHA_M2) blocks same-version configure.
        const tamperedRecord = makeInstalledRecord({
          migrations: [{ name: M1.name, sha256: SHA_M2 }],
        });
        const tamperedHarness = makeHarness({
          release: makeRelease('0.1.0', [M1]),
          initialStages: {
            prod: {
              kind: 'installed',
              stateStoreExists: true,
              record: tamperedRecord,
              stateFingerprint: 'fp-tampered',
            },
          },
        });
        const tamperedErr = yield* Effect.flip(
          runConfigure({
            stage: 'prod',
            edits: { logLevel: 'debug' },
            nonInteractive: true,
            yes: true,
            env: {
              GITHUB_CLIENT_SECRET: CANARY_GH_SECRET,
              NPM_SIGNING_PRIVATE_KEY: CANARY_NPM_KEY,
            },
          }).pipe(Effect.provide(tamperedHarness.layer)),
        );
        expect(tamperedErr.reason).toBe('upgrade_blocked');
        expect(tamperedHarness.engineCtrl.appliedRuns).toHaveLength(0);

        // 5. Live D1 migration drift (extra live row vs stored record) blocks rollback and configure.
        const driftHarness = makeHarness({
          release: makeRelease('0.1.0', [M1]),
          initialStages: {
            prod: {
              kind: 'installed',
              stateStoreExists: true,
              record: makeInstalledRecord({ migrations: [{ name: M1.name, sha256: SHA_M1 }] }),
              stateFingerprint: 'fp-drift',
            },
          },
          cfOps: CloudflareOps.makeTest({
            appliedMigrations: [
              { name: M1.name, sha256: SHA_M1 },
              { name: M3_ADDITIVE.name, sha256: SHA_M3 },
            ],
          }),
        });
        const driftErr = yield* Effect.flip(
          runConfigure({
            stage: 'prod',
            edits: { logLevel: 'debug' },
            nonInteractive: true,
            yes: true,
            env: {
              GITHUB_CLIENT_SECRET: CANARY_GH_SECRET,
              NPM_SIGNING_PRIVATE_KEY: CANARY_NPM_KEY,
            },
          }).pipe(Effect.provide(driftHarness.layer)),
        );
        expect(driftErr.reason).toBe('safety_blocked');
        expect(driftHarness.engineCtrl.appliedRuns).toHaveLength(0);

        // 6. Concurrent stage mutation during plan review/checkpoint (including absent -> present) aborts apply.
        const raceHarness = makeHarness({
          stateStoreExists: true,
          configFiles: { 'fresh.json': { adminEmail: 'admin@example.com' } },
          consoleOptions: { interactive: true, confirmAnswers: [true] },
        });
        const origInspect = raceHarness.engineCtrl.stages;
        const racePlanHarness = makeHarness({
          stateStoreExists: true,
          configFiles: { 'fresh.json': { adminEmail: 'admin@example.com' } },
          planOverride: (params) => {
            // Simulate another operator deploying the stage between inspect and plan!
            racePlanHarness.engineCtrl.stages.set(params.stage, {
              kind: 'installed',
              stateStoreExists: true,
              record: makeInstalledRecord(),
              stateFingerprint: 'fp-concurrent-deploy',
            });
            return {
              stackName: 'Tarlane',
              stage: params.stage,
              summary: {
                create: 7,
                update: 0,
                adopted: 0,
                replace: 0,
                delete: 0,
                orphaned: 0,
                run: 1,
                noop: 0,
              },
              resources: [],
              stateFingerprint: 'fp-concurrent-deploy',
            };
          },
        });
        expect(origInspect.size).toBe(0);
        const raceErr = yield* Effect.flip(
          runDeploy({
            stage: 'prod',
            configFile: 'fresh.json',
            nonInteractive: true,
            yes: true,
            env: {},
          }).pipe(Effect.provide(racePlanHarness.layer)),
        );
        expect(raceErr.reason).toBe('safety_blocked');
        expect(racePlanHarness.engineCtrl.appliedRuns).toHaveLength(0);
      }),
  );
});

const OPERATOR_ENV = {
  GITHUB_CLIENT_SECRET: CANARY_GH_SECRET,
  NPM_SIGNING_PRIVATE_KEY: CANARY_NPM_KEY,
};
const RECORDED_M1 = { name: M1.name, sha256: M1.sha256 };
const RECORDED_M3 = { name: M3_ADDITIVE.name, sha256: M3_ADDITIVE.sha256 };

function makeInstalledStage(
  record: DeploymentRecord,
  migrationEvidence?: MigrationStateEvidence,
): StageInspectionResult {
  return {
    kind: 'installed',
    stateStoreExists: true,
    record,
    stateFingerprint: 'fp-installed',
    migrationEvidence,
  };
}

/**
 * Record of a private workers.dev stage whose login provider isn't set up yet.
 */
function makePendingLoginRecord(settings?: Partial<EffectiveSettings>): DeploymentRecord {
  return makeInstalledRecord({
    settings: { ...DEFAULT_EFFECTIVE_SETTINGS, adminEmail: 'admin@example.com', ...settings },
    enabledProviders: [],
    requiredSecrets: [],
    onboarding: {
      status: 'pending_provider',
      domainMode: 'workers_dev',
      adminSeedConfigured: true,
    },
  });
}

function makeMigrationEvidence(
  overrides?: Partial<MigrationStateEvidence>,
): MigrationStateEvidence {
  return {
    databaseId: 'd1-prod-uuid',
    accountId: ACCOUNT_A,
    phase: 'settled',
    migrationHashes: { [M1.name]: M1.sha256, [M3_ADDITIVE.name]: M3_ADDITIVE.sha256 },
    ...overrides,
  };
}

describe('recovery after migrations were applied but the record was not saved', () => {
  function makeInterruptedHarness(options?: {
    readonly evidence?: MigrationStateEvidence | undefined;
    readonly live?: ReadonlyArray<{ readonly name: string; readonly sha256: string }>;
  }) {
    return makeHarness({
      release: makeRelease('0.1.1', [M1, M3_ADDITIVE, M2_BREAKING]),
      initialStages: {
        prod: {
          kind: 'incomplete',
          stateStoreExists: true,
          presentResources: ['Registry', 'Web'],
          missingResources: [],
          detail: 'Interrupted deployment: Web:updating',
          stateFingerprint: 'fp-interrupted',
          partialRecord: makeInstalledRecord(),
          migrationEvidence: options?.evidence,
        },
      },
      cfOps: CloudflareOps.makeTest({
        appliedMigrations: options?.live ?? [RECORDED_M1, RECORDED_M3],
      }),
      prober: healthyProber({ npmPrivate: false }),
    });
  }

  const runs = {
    upgrade: runUpgrade({
      stage: 'prod',
      yes: true,
      nonInteractive: true,
      acknowledgeMaintenance: true,
      env: OPERATOR_ENV,
    }).pipe(Effect.map((result) => result.applied)),
    resume: runDeploy({
      stage: 'prod',
      resume: true,
      yes: true,
      nonInteractive: true,
      acknowledgeMaintenance: true,
      env: OPERATOR_ENV,
    }).pipe(Effect.map((result) => result.applied)),
  };

  it.effect.each([
    ['upgrade', 'settled'],
    ['upgrade', 'updating'],
    ['resume', 'settled'],
    ['resume', 'updating'],
  ] as const)('continues with %s when the release and %s state agree with D1', ([command, phase]) =>
    Effect.gen(function* () {
      const harness = makeInterruptedHarness({
        evidence: makeMigrationEvidence(
          phase === 'settled' ? {} : { phase, migrationHashes: { [M1.name]: M1.sha256 } },
        ),
      });
      const applied = yield* runs[command].pipe(Effect.provide(harness.layer));
      expect(applied).toBe(true);
      expect(harness.engineCtrl.appliedRuns).toHaveLength(1);

      const output = harness.consoleCtrl.stdout.join('\n');
      expect(output).toContain('Recovering interrupted upgrade');
      expect(output).toContain(`${M3_ADDITIVE.name} (already applied, will not run again)`);
      expect(output).not.toContain(`${M2_BREAKING.name} (already applied`);
      harness.assertNoCanaryLeaks();
    }),
  );

  it.effect('still requires maintenance acknowledgement for breaking migrations', () =>
    Effect.gen(function* () {
      const harness = makeInterruptedHarness({ evidence: makeMigrationEvidence() });
      const error = yield* Effect.flip(
        runUpgrade({ stage: 'prod', yes: true, nonInteractive: true, env: OPERATOR_ENV }).pipe(
          Effect.provide(harness.layer),
        ),
      );
      expect(error.reason).toBe('upgrade_blocked');
      expect(harness.engineCtrl.appliedRuns).toHaveLength(0);
    }),
  );

  it.effect.each([
    ['no saved state', { evidence: undefined }],
    ['another database', { evidence: makeMigrationEvidence({ databaseId: 'd1-other-uuid' }) }],
    ['another account', { evidence: makeMigrationEvidence({ accountId: ACCOUNT_B }) }],
    [
      'settled state behind D1',
      { evidence: makeMigrationEvidence({ migrationHashes: { [M1.name]: M1.sha256 } }) },
    ],
    [
      'state ahead of D1',
      {
        evidence: makeMigrationEvidence({
          phase: 'updating',
          migrationHashes: {
            [M1.name]: M1.sha256,
            [M3_ADDITIVE.name]: M3_ADDITIVE.sha256,
            [M2_BREAKING.name]: M2_BREAKING.sha256,
          },
        }),
      },
    ],
    [
      'state with another digest',
      {
        evidence: makeMigrationEvidence({
          migrationHashes: { [M1.name]: M1.sha256, [M3_ADDITIVE.name]: SHA_M2 },
        }),
      },
    ],
    [
      'a rewritten live digest',
      {
        evidence: makeMigrationEvidence(),
        live: [RECORDED_M1, { name: M3_ADDITIVE.name, sha256: SHA_M2 }],
      },
    ],
    [
      'a live migration unknown to the release',
      {
        evidence: makeMigrationEvidence({
          migrationHashes: { [M1.name]: M1.sha256, 'unknown.sql': SHA_M3 },
        }),
        live: [RECORDED_M1, { name: 'unknown.sql', sha256: SHA_M3 }],
      },
    ],
    [
      'reordered live migrations',
      { evidence: makeMigrationEvidence(), live: [RECORDED_M3, RECORDED_M1] },
    ],
    ['fewer live migrations', { evidence: makeMigrationEvidence(), live: [] }],
  ] as const)('refuses to recover with %s', ([, options]) =>
    Effect.gen(function* () {
      for (const [run, reason] of [
        [runs.upgrade, 'safety_blocked'],
        [runs.resume, 'upgrade_blocked'],
      ] as const) {
        const harness = makeInterruptedHarness(options);
        const error = yield* Effect.flip(run.pipe(Effect.provide(harness.layer)));
        expect(error.reason).toBe(reason);
        expect(error.guidance).toContain('Reconcile D1 migration history');
        expect(harness.engineCtrl.appliedRuns).toHaveLength(0);
        expect(harness.filesCtrl.writes).toHaveLength(0);
      }
    }),
  );

  it.effect('never recovers from deploy without --resume, configure or rollback', () =>
    Effect.gen(function* () {
      const recoveryRecord: BackupRecord = {
        schemaVersion: 1,
        kind: 'checkpoint',
        createdAt: '2026-12-27T07:00:00.000Z',
        accountId: ACCOUNT_A,
        stackName: 'Tarlane',
        stage: 'prod',
        releaseVersion: '0.1.0',
        resources: makeInstalledRecord().resources,
        workerVersions: { npm: 'v1-n', docker: 'v1-d', web: 'v1-w' },
        d1Bookmark: { bookmark: 'bm', capturedAt: '2026-12-27T07:00:00.000Z', retentionNotice: '' },
        migrations: [RECORDED_M1, RECORDED_M3],
        limitations: [],
      };
      const common = { stage: 'prod', yes: true, nonInteractive: true, env: OPERATOR_ENV };
      for (const [run, reason] of [
        [Effect.asVoid(runDeploy(common)), 'upgrade_blocked'],
        [
          Effect.asVoid(runConfigure({ ...common, edits: { logLevel: 'debug' } })),
          'safety_blocked',
        ],
        [Effect.asVoid(runRollback({ ...common, recordPath: 'cp.json' })), 'rollback_blocked'],
      ] as const) {
        const harness = makeHarness({
          release: makeRelease('0.1.0', [M1, M3_ADDITIVE]),
          initialStages: {
            prod: makeInstalledStage(makeInstalledRecord(), makeMigrationEvidence()),
          },
          backupRecords: { 'cp.json': recoveryRecord },
          cfOps: CloudflareOps.makeTest({ appliedMigrations: [RECORDED_M1, RECORDED_M3] }),
        });
        const error = yield* Effect.flip(run.pipe(Effect.provide(harness.layer)));
        expect(error.reason).toBe(reason);
        expect(error.guidance).toContain('tarlane upgrade --stage prod');
        expect(harness.engineCtrl.appliedRuns).toHaveLength(0);
      }
    }),
  );
});

describe('guidance for incomplete stages', () => {
  const incomplete = {
    kind: 'incomplete',
    stateStoreExists: true,
    presentResources: ['Registry'],
    missingResources: ['Web'],
    detail: 'interrupted',
    stateFingerprint: 'fp-incomplete',
  } as const;
  const common = { stage: 'prod', yes: true, nonInteractive: true, env: OPERATOR_ENV };

  /**
   * Runs every command that inspects the stage. Returns the guidance of each refusal and how many
   * deployments or bootstraps were started.
   */
  const collectGuidance = Effect.fnUntraced(function* (stage: StageInspectionResult) {
    const guidance: Array<string | undefined> = [];
    let writes = 0;
    for (const run of [
      Effect.asVoid(runStatus({ stage: 'prod' })),
      Effect.asVoid(runDoctor({ stage: 'prod' })),
      Effect.asVoid(runDeploy(common)),
      Effect.asVoid(runConfigure({ ...common, edits: { logLevel: 'debug' } })),
    ]) {
      const harness = makeHarness({ initialStages: { prod: stage } });
      const error = yield* Effect.flip(run.pipe(Effect.provide(harness.layer)));
      guidance.push(error.guidance);
      writes += harness.engineCtrl.appliedRuns.length + harness.engineCtrl.bootstrapCalls.length;
    }

    return { guidance, writes };
  });

  it.effect('does not suggest rejected commands when no deployment record exists', () =>
    Effect.gen(function* () {
      const { guidance, writes } = yield* collectGuidance(incomplete);
      expect(writes).toBe(0);
      for (const run of [
        Effect.asVoid(runDeploy({ ...common, resume: true })),
        Effect.asVoid(runUpgrade(common)),
        Effect.asVoid(runBackup({ stage: 'prod' })),
      ]) {
        const harness = makeHarness({ initialStages: { prod: incomplete } });
        const error = yield* Effect.flip(run.pipe(Effect.provide(harness.layer)));
        expect(['state_incomplete', 'state_error']).toContain(error.reason);
        guidance.push(error.guidance);
      }

      for (const text of guidance) {
        expect(text).toContain('unused stage name');
        expect(text).toContain('tarlane destroy --stage prod');
        expect(text).toContain('Recover a failed first install');
        expect(text).not.toContain('Re-run');
      }
    }),
  );

  it.effect('suggests resuming when a deployment record exists', () =>
    Effect.gen(function* () {
      const { guidance, writes } = yield* collectGuidance({
        ...incomplete,
        partialRecord: makeInstalledRecord(),
      });
      expect(writes).toBe(0);
      for (const text of guidance) {
        expect(text).toContain('tarlane deploy --stage prod --resume');
      }
    }),
  );

  it.effect('points an unreadable record to the CLI version that wrote it', () =>
    Effect.gen(function* () {
      const { guidance, writes } = yield* collectGuidance({
        ...incomplete,
        unreadableRecord: true,
      });
      expect(writes).toBe(0);
      for (const text of guidance) {
        expect(text).toContain('last managed the stage');
      }
    }),
  );
});

describe('continuing an interrupted stage', () => {
  const RECORDED_M2 = { name: M2_BREAKING.name, sha256: M2_BREAKING.sha256 };
  const WEB_MISSING = 'Worker tarlane-prod-web (web) does not exist in Cloudflare';
  const interrupted: StageInspectionResult = {
    kind: 'incomplete',
    stateStoreExists: true,
    presentResources: ['Registry'],
    missingResources: ['Web'],
    detail: 'interrupted',
    stateFingerprint: 'fp-interrupted',
    partialRecord: makeInstalledRecord(),
    migrationEvidence: makeMigrationEvidence({
      migrationHashes: { [M1.name]: M1.sha256, [M2_BREAKING.name]: M2_BREAKING.sha256 },
    }),
  };
  const common = { stage: 'prod', yes: true, nonInteractive: true, env: OPERATOR_ENV };

  function makeInterrupted(params: {
    readonly stage?: StageInspectionResult;
    readonly missing?: ReadonlyArray<string>;
    readonly live?: ReadonlyArray<typeof RECORDED_M1>;
  }) {
    const missing = params.missing ?? [];
    return makeHarness({
      release: makeRelease('0.1.1', [M1, M2_BREAKING]),
      initialStages: { prod: params.stage ?? interrupted },
      cfOps: CloudflareOps.makeTest({
        appliedMigrations: params.live ?? [RECORDED_M1, RECORDED_M2],
        workerVersions: { npm: 'v1', docker: 'v1', web: missing.length > 0 ? undefined : 'v1' },
        verifyLiveStorage: {
          databaseExists: true,
          bucketExists: true,
          missingResources: missing,
          missingWorkers: missing.filter((issue) => issue === WEB_MISSING),
        },
      }),
      prober: healthyProber({ npmPrivate: false }),
    });
  }

  it.effect('does not count breaking migrations that already ran as pending', () =>
    Effect.gen(function* () {
      const upgraded = makeInterrupted({});
      const result = yield* runUpgrade(common).pipe(Effect.provide(upgraded.layer));
      expect(result.pendingMigrations).toEqual([]);
      expect(result.applied).toBe(true);

      const resumed = makeInterrupted({});
      const deployed = yield* runDeploy({ ...common, resume: true }).pipe(
        Effect.provide(resumed.layer),
      );
      expect(deployed.applied).toBe(true);
    }),
  );

  it.effect('creates a missing Worker again, but only for an interrupted stage', () =>
    Effect.gen(function* () {
      for (const run of [
        Effect.asVoid(runUpgrade(common)),
        Effect.asVoid(runDeploy({ ...common, resume: true })),
      ]) {
        const harness = makeInterrupted({ missing: [WEB_MISSING] });
        // The fake keeps reporting the Worker as missing, so only the health check afterwards fails.
        const error = yield* Effect.flip(run.pipe(Effect.provide(harness.layer)));
        expect(error.reason).toBe('probe_failed');
        expect(harness.engineCtrl.appliedRuns).toHaveLength(1);
        expect(harness.consoleCtrl.stdout.join('\n')).toContain('this run creates it again');
      }

      const installed = makeInterrupted({
        stage: makeInstalledStage(makeInstalledRecord()),
        missing: [WEB_MISSING],
        live: [RECORDED_M1],
      });
      const mismatched = makeInterrupted({ missing: [WEB_MISSING, 'DB binding mismatch'] });
      for (const harness of [installed, mismatched]) {
        const error = yield* Effect.flip(runUpgrade(common).pipe(Effect.provide(harness.layer)));
        expect(error.reason).toBe('safety_blocked');
        expect(harness.engineCtrl.appliedRuns).toEqual([]);
      }
    }),
  );

  it.effect('backs up an interrupted stage, as upgrade advises before a breaking migration', () =>
    Effect.gen(function* () {
      const harness = makeInterrupted({ missing: [WEB_MISSING] });
      const { backup } = yield* runBackup({ stage: 'prod', exportD1: true }).pipe(
        Effect.provide(harness.layer),
      );
      expect(backup.migrations).toEqual([RECORDED_M1, RECORDED_M2]);
      expect(backup.workerVersions.web).toBeUndefined();
      expect(harness.consoleCtrl.stdout.join('\n')).toContain('web=missing');
    }),
  );
});

describe('confirmations without a prompt', () => {
  const env = OPERATOR_ENV;
  const installed = { prod: makeInstalledStage(makeInstalledRecord()) };

  it.effect('refuses --non-interactive without --yes, even in a terminal', () =>
    Effect.gen(function* () {
      const recoveryRecord = yield* runBackup({ stage: 'prod' }).pipe(
        Effect.map(({ backup }) => backup),
        Effect.provide(makeHarness({ initialStages: installed }).layer),
      );
      const common = { stage: 'prod', nonInteractive: true, env };
      for (const run of [
        Effect.asVoid(runDeploy(common)),
        Effect.asVoid(runConfigure({ ...common, edits: { logLevel: 'debug' } })),
        Effect.asVoid(runUpgrade(common)),
        Effect.asVoid(runRollback({ ...common, recordPath: 'cp.json' })),
      ]) {
        const harness = makeHarness({
          initialStages: installed,
          backupRecords: { 'cp.json': recoveryRecord },
          consoleOptions: { interactive: true, confirmAnswers: [true, true] },
        });
        const error = yield* Effect.flip(run.pipe(Effect.provide(harness.layer)));
        expect(error.guidance).toContain('--yes');
        expect(harness.engineCtrl.appliedRuns).toEqual([]);
      }
    }),
  );

  it.effect('does not create the state store without approval', () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        stateStoreExists: false,
        configFiles: { 'new.json': { adminEmail: 'admin@example.com' } },
        consoleOptions: { interactive: true },
      });
      const error = yield* Effect.flip(
        runDeploy({ configFile: 'new.json', nonInteractive: true, env: {} }).pipe(
          Effect.provide(harness.layer),
        ),
      );
      expect(error.guidance).toContain('--yes');
      expect(harness.engineCtrl.bootstrapCalls).toEqual([]);
    }),
  );
});

describe('outdated and newer state stores', () => {
  const outdated = { kind: 'outdated', version: 8 } as const;
  const configFiles = { 'new.json': { adminEmail: 'admin@example.com' } };
  const deployOptions = { configFile: 'new.json', nonInteractive: true, env: OPERATOR_ENV };

  it.effect('updates an outdated store once approved, then deploys', () =>
    Effect.gen(function* () {
      const harness = makeHarness({ stateStore: outdated, configFiles });
      const result = yield* runDeploy({ ...deployOptions, yes: true }).pipe(
        Effect.provide(harness.layer),
      );
      expect(result.applied).toBe(true);
      expect(harness.engineCtrl.bootstrapCalls).toEqual([ACCOUNT_A]);
      expect(harness.consoleCtrl.stdout.join('\n')).toContain('has version 8');
    }),
  );

  it.effect('does not update the store without approval or in a dry run', () =>
    Effect.gen(function* () {
      const unapproved = makeHarness({ stateStore: outdated, configFiles });
      const confirmation = yield* Effect.flip(
        runDeploy(deployOptions).pipe(Effect.provide(unapproved.layer)),
      );
      expect(confirmation.guidance).toContain('--yes');
      expect(unapproved.engineCtrl.bootstrapCalls).toEqual([]);

      const dryRun = makeHarness({ stateStore: outdated, configFiles });
      const error = yield* Effect.flip(
        runDeploy({ ...deployOptions, yes: true, dryRun: true }).pipe(Effect.provide(dryRun.layer)),
      );
      expect(error.guidance).toContain('without --dry-run');
      expect(dryRun.engineCtrl.bootstrapCalls).toEqual([]);
    }),
  );

  it.effect('updates the store on upgrade, but never on status', () =>
    Effect.gen(function* () {
      const record = makeInstalledRecord({ releaseVersion: '0.1.0' });
      const initialStages = {
        prod: { kind: 'installed', stateStoreExists: true, record, stateFingerprint: 'fp-1' },
      } as const;
      const upgrade = makeHarness({ stateStore: outdated, initialStages });
      // The health check after the upgrade is not part of this test.
      yield* runUpgrade({ stage: 'prod', nonInteractive: true, yes: true, env: OPERATOR_ENV }).pipe(
        Effect.exit,
        Effect.provide(upgrade.layer),
      );
      expect(upgrade.engineCtrl.bootstrapCalls).toEqual([ACCOUNT_A]);
      expect(upgrade.engineCtrl.appliedRuns).toHaveLength(1);

      const status = makeHarness({ stateStore: outdated, initialStages });
      yield* Effect.flip(runStatus({ stage: 'prod' }).pipe(Effect.provide(status.layer)));
      expect(status.engineCtrl.bootstrapCalls).toEqual([]);
    }),
  );

  it.effect('never touches a newer store', () =>
    Effect.gen(function* () {
      const harness = makeHarness({ stateStore: { kind: 'newer', version: 10 }, configFiles });
      const error = yield* Effect.flip(
        runDeploy({ ...deployOptions, yes: true }).pipe(Effect.provide(harness.layer)),
      );
      expect(error.message).toContain('newer');
      expect(harness.engineCtrl.bootstrapCalls).toEqual([]);
      expect(harness.engineCtrl.appliedRuns).toEqual([]);
    }),
  );
});

describe('stage and domain selection', () => {
  const common = { nonInteractive: true, yes: true, env: OPERATOR_ENV };

  it.effect('takes the stage from the config file unless --stage names another one', () =>
    Effect.gen(function* () {
      const configFiles = { 's.json': { stage: 'staging', adminEmail: 'admin@example.com' } };
      const harness = makeHarness({ configFiles });
      yield* runDeploy({ ...common, configFile: 's.json' }).pipe(Effect.provide(harness.layer));
      expect(harness.engineCtrl.appliedRuns.map((run) => run.stage)).toEqual(['staging']);

      const conflict = makeHarness({ configFiles });
      const error = yield* Effect.flip(
        runDeploy({ ...common, stage: 'prod', configFile: 's.json' }).pipe(
          Effect.provide(conflict.layer),
        ),
      );
      expect(error.reason).toBe('invalid_target');
    }),
  );

  it.effect('keeps custom domains on prod unless domainStage names the stage', () =>
    Effect.gen(function* () {
      const config = {
        webDomain: 'tarlane.example.com',
        adminEmail: 'admin@example.com',
        githubClientId: 'gh-id',
      };
      const configFiles = {
        'default.json': config,
        'named.json': { ...config, domainStage: 'staging' },
      };
      const run = (stage: string, configFile: string) => {
        const harness = makeHarness({ configFiles });
        return runDeploy({ ...common, stage, configFile }).pipe(Effect.provide(harness.layer));
      };
      const error = yield* Effect.flip(run('staging', 'default.json'));
      expect(error.reason).toBe('invalid_target');
      expect(error.guidance).toContain('"domainStage" to "staging"');
      const prod = yield* run('prod', 'default.json');
      expect(prod.record?.settings.domainStage).toBe('prod');
      expect((yield* run('staging', 'named.json')).applied).toBe(true);
    }),
  );

  it.effect('allows two-step login setup when only a registry has a custom domain', () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        configFiles: {
          'npm.json': { npmDomain: 'npm.example.com', adminEmail: 'admin@example.com' },
        },
      });
      const result = yield* runDeploy({ ...common, configFile: 'npm.json' }).pipe(
        Effect.provide(harness.layer),
      );
      expect(result).toMatchObject({ applied: true, ready: false });
    }),
  );
});

describe('login provider choice in the wizard', () => {
  const { githubClientId: _github, ...settings } = makeInstalledRecord().settings;
  const okta = makeInstalledRecord({
    settings: { ...settings, oktaIssuer: 'https://acme.okta.com', oktaClientId: 'okta-id' },
    enabledProviders: ['okta'],
    requiredSecrets: ['OKTA_CLIENT_SECRET'],
  });

  it.effect('keeps the configured provider by default', () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        initialStages: { prod: makeInstalledStage(okta) },
        consoleOptions: { interactive: true, confirmAnswers: [true] },
        prober: healthyProber({ npmPrivate: false }),
      });
      yield* runDeploy({ stage: 'prod', env: { OKTA_CLIENT_SECRET: 'secret' } }).pipe(
        Effect.provide(harness.layer),
      );
      const [run] = harness.engineCtrl.appliedRuns;
      expect(run?.secretNames).toEqual(['OKTA_CLIENT_SECRET']);
      expect(run?.settings.githubClientId).toBeUndefined();
    }),
  );
});

describe('usage errors', () => {
  it.effect.each([
    [['destroy'], '--stage'],
    [['rollback'], '--record'],
    [['deploy', '--statge', 'prod'], '--statge'],
  ] satisfies Array<[Array<string>, string]>)('names the wrong flag of %s', ([argv, flag]) =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.flip(runTarlaneCli(argv).pipe(Effect.provide(harness.layer)));
      const output = harness.consoleCtrl.stderr.join('\n');
      expect(output).toContain(flag);
      expect(output).not.toContain('Help requested');
    }),
  );

  it.effect('prints no error for a bare command', () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.exit(runTarlaneCli([]).pipe(Effect.provide(harness.layer)));
      expect(harness.consoleCtrl.stderr).toEqual([]);
    }),
  );
});

describe('backup contents and failed backups', () => {
  const initialStages = { prod: makeInstalledStage(makeInstalledRecord()) };
  const fullBackup = { stage: 'prod', out: 'full.json', exportD1: true, inventoryR2: true };

  it.effect('names the saved SQL export when the R2 inventory fails, then allows a new path', () =>
    Effect.gen(function* () {
      const failing = makeHarness({
        initialStages,
        cfOps: CloudflareOps.makeTest({
          r2Inventory: new CliOperatorError({
            reason: 'cloudflare_api_failed',
            message: 'R2 listing failed.',
          }),
        }),
      });
      const error = yield* Effect.flip(runBackup(fullBackup).pipe(Effect.provide(failing.layer)));
      expect(error.reason).toBe('cloudflare_api_failed');
      expect(error.message).toContain('NOT saved');
      expect(error.guidance).toContain('full.d1.sql');
      expect(failing.filesCtrl.writes.map((write) => write.path)).toEqual(['full.d1.sql']);

      const retry = makeHarness({ initialStages, existingPaths: new Set(['full.d1.sql']) });
      const refused = yield* Effect.flip(runBackup(fullBackup).pipe(Effect.provide(retry.layer)));
      expect(refused.reason).toBe('backup_failed');
      expect(refused.message).toContain('full.d1.sql');
      expect(refused.guidance).toContain('new output path');
      expect(retry.cfOpsCtrl.calls.some((call) => call.startsWith('exportD1Sql'))).toBe(false);
      expect(retry.filesCtrl.writes).toHaveLength(0);

      const saved = yield* runBackup({ ...fullBackup, out: 'second.json' }).pipe(
        Effect.provide(retry.layer),
      );
      expect(saved.path).toBe('second.json');
    }),
  );

  it.effect('names every sidecar when the recovery record itself cannot be written', () =>
    Effect.gen(function* () {
      const harness = makeHarness({ initialStages, failWritePaths: new Set(['full.json']) });
      const error = yield* Effect.flip(runBackup(fullBackup).pipe(Effect.provide(harness.layer)));
      expect(error.reason).toBe('backup_failed');
      expect(error.guidance).toContain('full.d1.sql, full.r2-inventory.json');
    }),
  );

  it.effect('records the migrations applied to D1 and reports drift', () =>
    Effect.gen(function* () {
      const drifted = makeHarness({
        initialStages,
        cfOps: CloudflareOps.makeTest({ appliedMigrations: [RECORDED_M1, RECORDED_M3] }),
      });
      const saved = yield* runBackup({ stage: 'prod' }).pipe(Effect.provide(drifted.layer));
      expect(saved.backup.migrations).toEqual([RECORDED_M1, RECORDED_M3]);
      expect(saved.backup.limitations.join('\n')).toContain('differed from the deployment record');
      expect(drifted.consoleCtrl.stdout.join('\n')).toContain('Warning: D1 has 2 applied');

      const matching = makeHarness({ initialStages });
      const clean = yield* runBackup({ stage: 'prod' }).pipe(Effect.provide(matching.layer));
      expect(clean.backup.migrations).toEqual([RECORDED_M1]);
      expect(clean.backup.limitations.join('\n')).not.toContain('differed');
      expect(matching.consoleCtrl.stdout.join('\n')).not.toContain('Warning');
    }),
  );

  it.effect('fails without writing files when the applied migrations cannot be read', () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        initialStages,
        cfOps: CloudflareOps.makeTest({
          appliedMigrations: new CliOperatorError({
            reason: 'cloudflare_api_failed',
            message: 'D1 query failed.',
          }),
        }),
      });
      const error = yield* Effect.flip(runBackup(fullBackup).pipe(Effect.provide(harness.layer)));
      expect(error.reason).toBe('cloudflare_api_failed');
      expect(harness.filesCtrl.writes).toHaveLength(0);
    }),
  );

  it.effect.each([
    [true, 'is PARTIAL'],
    [false, 'complete listing'],
  ] as const)('labels an R2 inventory with truncated=%s', ([truncated, label]) =>
    Effect.gen(function* () {
      const harness = makeHarness({
        initialStages,
        cfOps: CloudflareOps.makeTest({
          appliedMigrations: [RECORDED_M1],
          r2Inventory: {
            bucketName: 'tarlane-prod-artifacts',
            objectCount: 1,
            totalBytes: 10,
            truncated,
            objects: [{ key: 'a', size: 10 }],
          },
        }),
      });
      const saved = yield* runBackup(fullBackup).pipe(Effect.provide(harness.layer));
      expect(harness.consoleCtrl.stdout.join('\n')).toContain(label);
      expect(saved.backup.r2Inventory?.truncated).toBe(truncated);
      expect(saved.backup.limitations.some((text) => text.includes('PARTIAL'))).toBe(truncated);
    }),
  );
});

describe('verification after apply', () => {
  const upgrade = { stage: 'prod', yes: true, nonInteractive: true, env: OPERATOR_ENV };

  it.effect('reports an upgrade during onboarding as applied but not ready', () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        release: makeRelease('0.1.1'),
        initialStages: { prod: makeInstalledStage(makePendingLoginRecord()) },
      });
      const result = yield* runUpgrade(upgrade).pipe(Effect.provide(harness.layer));
      expect(result.applied).toBe(true);
      expect(result.healthy).toBe(false);

      const output = harness.consoleCtrl.stdout.join('\n');
      expect(output).toContain('NOT YET READY');
      expect(output).toContain('/api/auth/github/callback');
      expect(output).toContain('npx @tarlane/cli@0.1.1 deploy --stage prod --resume');

      const doctor = yield* Effect.flip(
        runDoctor({ stage: 'prod' }).pipe(Effect.provide(harness.layer)),
      );
      expect(doctor.reason).toBe('probe_failed');
    }),
  );

  it.effect('still fails an onboarding upgrade when another required check fails', () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        release: makeRelease('0.1.1'),
        initialStages: { prod: makeInstalledStage(makePendingLoginRecord()) },
        prober: healthyProber({ failWeb: true }),
      });
      const error = yield* Effect.flip(runUpgrade(upgrade).pipe(Effect.provide(harness.layer)));
      expect(error.reason).toBe('probe_failed');
      expect(error.message).toContain('APPLIED');
    }),
  );

  it.effect('repeats a failed probe until the new deployment answers', () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        release: makeRelease('0.1.1'),
        initialStages: { prod: makeInstalledStage(makeInstalledRecord()) },
        prober: healthyProber({ npmPrivate: false, webFailuresBeforeSuccess: 2 }),
      });
      const result = yield* runUpgrade(upgrade).pipe(Effect.provide(harness.layer));
      expect(result.healthy).toBe(true);
      expect(harness.engineCtrl.appliedRuns).toHaveLength(1);

      const { probedUrls } = harness.proberCtrl;
      expect(probedUrls.filter((url) => url.endsWith('/login'))).toHaveLength(3);
      expect(probedUrls.filter((url) => url.endsWith('/-/ping'))).toHaveLength(1);
    }),
  );

  it.effect('stops after a bounded number of probes, and doctor probes only once', () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        release: makeRelease('0.1.1'),
        initialStages: { prod: makeInstalledStage(makeInstalledRecord()) },
        prober: healthyProber({ npmPrivate: false, failWeb: true }),
      });
      const error = yield* Effect.flip(runUpgrade(upgrade).pipe(Effect.provide(harness.layer)));
      expect(error.reason).toBe('probe_failed');
      expect(harness.engineCtrl.appliedRuns).toHaveLength(1);
      expect(harness.consoleCtrl.stdout.join('\n')).toContain('after 4 attempts');

      const { probedUrls } = harness.proberCtrl;
      expect(probedUrls.filter((url) => url.endsWith('/login'))).toHaveLength(4);

      yield* Effect.flip(runDoctor({ stage: 'prod' }).pipe(Effect.provide(harness.layer)));
      expect(probedUrls.filter((url) => url.endsWith('/login'))).toHaveLength(5);
    }),
  );
});

describe('settings changes on an existing stage', () => {
  const common = { stage: 'prod', yes: true, nonInteractive: true, env: OPERATOR_ENV };
  const publicNpm = healthyProber({ npmPrivate: false });

  it.effect.each(['registryRequireAuth', 'dockerRequireAuth'] as const)(
    'refuses %s=false from deploy and configure while login setup is pending',
    (field) =>
      Effect.gen(function* () {
        const harness = makeHarness({
          initialStages: { prod: makeInstalledStage(makePendingLoginRecord()) },
          configFiles: { 'open.json': { [field]: false } },
        });
        for (const run of [
          Effect.asVoid(runDeploy({ ...common, configFile: 'open.json', resume: true })),
          Effect.asVoid(runConfigure({ ...common, configFile: 'open.json' })),
        ]) {
          const error = yield* Effect.flip(run.pipe(Effect.provide(harness.layer)));
          expect(error.reason).toBe('validation_failed');
          expect(error.message).toContain('must keep both registries private');
        }

        expect(harness.engineCtrl.appliedRuns).toHaveLength(0);
      }),
  );

  it.effect('opens the registries together with the login provider that ends onboarding', () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        initialStages: { prod: makeInstalledStage(makePendingLoginRecord()) },
        configFiles: {
          'open.json': {
            githubClientId: 'gh-id',
            registryRequireAuth: false,
            dockerRequireAuth: false,
          },
        },
        prober: healthyProber({ npmPrivate: false, dockerPrivate: false }),
      });
      const result = yield* runDeploy({ ...common, configFile: 'open.json', resume: true }).pipe(
        Effect.provide(harness.layer),
      );
      expect(result.ready).toBe(true);
      expect(result.record?.settings.registryRequireAuth).toBe(false);
    }),
  );

  it.effect.each([
    [{}, 'npm registry private, Docker registry private'],
    [{ registryRequireAuth: false }, 'npm registry public, Docker registry private'],
  ] as const)('reports the actual registry access of a pending stage (%j)', ([settings, text]) =>
    Effect.gen(function* () {
      const harness = makeHarness({
        initialStages: { prod: makeInstalledStage(makePendingLoginRecord(settings)) },
      });
      const result = yield* runDeploy(common).pipe(Effect.provide(harness.layer));
      expect(result.applied).toBe(true);
      expect(result.ready).toBe(false);

      const output = harness.consoleCtrl.stdout.join('\n');
      expect(output).toContain(text);
      expect(output).toContain('npx @tarlane/cli@0.1.0 deploy --stage prod --resume');
    }),
  );

  it.effect.each([[[]], [[' ']], [['auth0', '']]] as const)(
    'rejects the Auth0 connection list %j and only clears it with null',
    ([connections]) =>
      Effect.gen(function* () {
        const base = makeInstalledRecord();
        const record = makeInstalledRecord({
          settings: {
            ...base.settings,
            githubClientId: undefined,
            auth0Issuer: 'https://tenant.auth0.com/',
            auth0ClientId: 'auth0-id',
            auth0AllowedConnections: ['samlp'],
          },
          enabledProviders: ['auth0'],
          requiredSecrets: ['AUTH0_CLIENT_SECRET'],
        });
        const harness = makeHarness({
          initialStages: { prod: makeInstalledStage(record) },
          configFiles: {
            'blank.json': { auth0AllowedConnections: connections },
            'clear.json': { auth0AllowedConnections: null },
          },
          prober: publicNpm,
        });
        const auth0 = { ...common, env: { AUTH0_CLIENT_SECRET: 'auth0-secret' } };
        for (const run of [
          Effect.asVoid(runDeploy({ ...auth0, configFile: 'blank.json' })),
          Effect.asVoid(runConfigure({ ...auth0, configFile: 'blank.json' })),
        ]) {
          const error = yield* Effect.flip(run.pipe(Effect.provide(harness.layer)));
          expect(error.reason).toBe('validation_failed');
          expect(error.message).toContain('auth0AllowedConnections');
        }

        expect(harness.engineCtrl.appliedRuns).toHaveLength(0);
        const cleared = yield* runConfigure({ ...auth0, configFile: 'clear.json' }).pipe(
          Effect.provide(harness.layer),
        );
        expect(cleared.changedFields).toEqual(['auth0AllowedConnections']);
        expect(cleared.record?.settings.auth0AllowedConnections).toBeUndefined();
      }),
  );

  it.effect('keeps custom hostnames when the wizard is accepted as offered', () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        initialStages: { prod: makeInstalledStage(makeInstalledRecord()) },
        consoleOptions: { interactive: true, confirmAnswers: [true] },
        prober: publicNpm,
      });
      const result = yield* runDeploy({ stage: 'prod', env: OPERATOR_ENV }).pipe(
        Effect.provide(harness.layer),
      );
      expect(result.record?.settings).toMatchObject({
        webDomain: 'tarlane.example.com',
        npmDomain: 'npm.tarlane.example.com',
        dockerDomain: 'docker.tarlane.example.com',
        domainStage: 'prod',
      });

      const output = harness.consoleCtrl.stdout.join('\n');
      expect(output).toContain('Current hostnames of this stage:');
      expect(output).toContain('no non-secret setting changes');
      expect(output).not.toContain('IMPACT');
    }),
  );

  it.effect('shows what removing custom hostnames affects before the wizard asks to apply', () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        initialStages: { prod: makeInstalledStage(makeInstalledRecord()) },
        consoleOptions: {
          interactive: true,
          selectAnswers: ['workers_dev', 'github'],
          confirmAnswers: [false],
        },
      });
      const error = yield* Effect.flip(
        runDeploy({ stage: 'prod', env: OPERATOR_ENV }).pipe(Effect.provide(harness.layer)),
      );
      expect(error.reason).toBe('cancelled');
      expect(harness.engineCtrl.appliedRuns).toHaveLength(0);

      const output = harness.consoleCtrl.stdout.join('\n');
      expect(output).toContain('webDomain: tarlane.example.com -> (unset)');
      expect(output).toContain('dockerDomain: docker.tarlane.example.com -> (unset)');
      expect(output).toContain('changes OIDC audience');
      expect(output).toContain('changes OAuth/OIDC callback URLs');
    }),
  );

  it.effect.each(['deploy', 'configure'] as const)(
    'removes an optional secret named in disabledOptionalSecrets with %s',
    (command) =>
      Effect.gen(function* () {
        const harness = makeHarness({
          initialStages: { prod: makeInstalledStage(makeInstalledRecord()) },
          configFiles: {
            'empty.json': { enabledOptionalSecrets: [] },
            'conflict.json': {
              enabledOptionalSecrets: ['NPM_SIGNING_PRIVATE_KEY'],
              disabledOptionalSecrets: ['NPM_SIGNING_PRIVATE_KEY'],
            },
            'disable.json': { disabledOptionalSecrets: ['NPM_SIGNING_PRIVATE_KEY'] },
          },
          prober: publicNpm,
        });
        const env = { GITHUB_CLIENT_SECRET: CANARY_GH_SECRET };
        const run = (configFile: string) => {
          const options = { ...common, env, configFile };
          return (
            command === 'deploy'
              ? Effect.map(runDeploy(options), (result) => result.record)
              : Effect.map(runConfigure(options), (result) => result.record)
          ).pipe(Effect.provide(harness.layer));
        };
        const omitted = yield* Effect.flip(run('empty.json'));
        expect(omitted.reason).toBe('secret_missing');

        const conflict = yield* Effect.flip(run('conflict.json'));
        expect(conflict.reason).toBe('validation_failed');
        expect(conflict.message).toContain('NPM_SIGNING_PRIVATE_KEY');
        expect(harness.engineCtrl.appliedRuns).toHaveLength(0);

        const record = yield* run('disable.json');
        expect(record?.requiredSecrets).toEqual(['GITHUB_CLIENT_SECRET']);
        expect(harness.consoleCtrl.stdout.join('\n')).toContain(
          'Operator secrets removed: NPM_SIGNING_PRIVATE_KEY',
        );
      }),
  );

  it.effect('removes optional secrets with a repeatable configure flag', () =>
    Effect.gen(function* () {
      const record = makeInstalledRecord({
        settings: {
          ...makePendingLoginRecord().settings,
          cloudflareAccountId: ACCOUNT_A,
        },
        enabledProviders: [],
        requiredSecrets: ['ANALYTICS_API_TOKEN', 'NPM_SIGNING_PRIVATE_KEY'],
      });
      const harness = makeHarness({ initialStages: { prod: makeInstalledStage(record) } });
      // The missing login provider fails verification, but only after the change was applied.
      const error = yield* Effect.flip(
        runTarlaneCli([
          'configure',
          '--disable-optional-feature',
          'NPM_SIGNING_PRIVATE_KEY',
          '--disable-optional-feature=ANALYTICS_API_TOKEN',
          '--non-interactive',
          '--yes',
        ]).pipe(Effect.provide(harness.layer)),
      );
      expect(error).toMatchObject({ reason: 'probe_failed' });
      expect(harness.engineCtrl.appliedRuns[0]?.secretNames).toEqual([]);
    }),
  );

  it.effect.each(['deploy', 'configure'] as const)(
    'retires the secret of a login provider cleared with null using %s',
    (command) =>
      Effect.gen(function* () {
        const harness = makeHarness({
          initialStages: {
            prod: makeInstalledStage(
              makeInstalledRecord({ requiredSecrets: ['GITHUB_CLIENT_SECRET'] }),
            ),
          },
          configFiles: {
            'add.json': { googleClientId: 'google-id' },
            'switch.json': { githubClientId: null, googleClientId: 'google-id' },
          },
          prober: publicNpm,
        });
        const env = { GOOGLE_CLIENT_SECRET: 'google-secret' };
        const run = (configFile: string) => {
          const options = { ...common, env, configFile };
          return (
            command === 'deploy'
              ? Effect.map(runDeploy(options), (result) => result.record)
              : Effect.map(runConfigure(options), (result) => result.record)
          ).pipe(Effect.provide(harness.layer));
        };
        const kept = yield* Effect.flip(run('add.json'));
        expect(kept.reason).toBe('secret_missing');
        expect(kept.message).toContain('GITHUB_CLIENT_SECRET');

        const record = yield* run('switch.json');
        expect(record?.enabledProviders).toEqual(['google']);
        expect(record?.requiredSecrets).toEqual(['GOOGLE_CLIENT_SECRET']);
      }),
  );
});

describe('download count settings', () => {
  const env = { ...OPERATOR_ENV, ANALYTICS_API_TOKEN: 'analytics-token' };
  const common = { stage: 'prod', yes: true, nonInteractive: true, env };

  it.effect('refuses a first install with a token but no account ID', () =>
    Effect.gen(function* () {
      const settings: ConfigFileInput = {
        adminEmail: 'admin@example.com',
        enabledOptionalSecrets: ['ANALYTICS_API_TOKEN'],
      };
      const harness = makeHarness({
        stateStoreExists: false,
        configFiles: {
          'unpaired.json': settings,
          'paired.json': { ...settings, cloudflareAccountId: ACCOUNT_A },
        },
      });
      const error = yield* Effect.flip(
        runDeploy({ ...common, configFile: 'unpaired.json' }).pipe(Effect.provide(harness.layer)),
      );
      expect(error.reason).toBe('validation_failed');
      expect(error.guidance).toContain('cloudflareAccountId');
      expect(harness.engineCtrl.bootstrapCalls).toHaveLength(0);
      expect(harness.engineCtrl.appliedRuns).toHaveLength(0);

      const paired = yield* runDeploy({ ...common, configFile: 'paired.json' }).pipe(
        Effect.provide(harness.layer),
      );
      expect(paired.applied).toBe(true);
    }),
  );

  it.effect('lets a stage saved without the account ID add it', () =>
    Effect.gen(function* () {
      const record = makeInstalledRecord({
        requiredSecrets: ['ANALYTICS_API_TOKEN', ...makeInstalledRecord().requiredSecrets],
      });
      const harness = makeHarness({
        initialStages: { prod: makeInstalledStage(record) },
        configFiles: { 'account.json': { cloudflareAccountId: ACCOUNT_A } },
        prober: healthyProber({ npmPrivate: false }),
      });
      const checks = yield* runDoctor({ stage: 'prod' }).pipe(Effect.provide(harness.layer));
      expect(checks.find((check) => check.id === 'config.download_counts')?.status).toBe('warn');

      const blocked = yield* Effect.flip(runUpgrade(common).pipe(Effect.provide(harness.layer)));
      expect(blocked.reason).toBe('validation_failed');
      expect(harness.engineCtrl.appliedRuns).toHaveLength(0);

      const result = yield* runConfigure({ ...common, configFile: 'account.json' }).pipe(
        Effect.provide(harness.layer),
      );
      expect(result.applied).toBe(true);
      expect(result.record?.settings.cloudflareAccountId).toBe(ACCOUNT_A);
    }),
  );
});

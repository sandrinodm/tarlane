import { NodeFileSystem, NodePath } from '@effect/platform-node';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Layer, Redacted, Schema } from 'effect';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ManifestMigration, ReleaseManifest } from '../schemas.ts';
import type { MigrationStateEvidence } from './migrations.ts';
import type { EvaluatedPlan } from './plan-safety.ts';

import { DEFAULT_EFFECTIVE_SETTINGS } from '../schemas.ts';
import { ReleaseLoader, sha256Hex } from '../services/release.ts';
import { TARLANE_LOGICAL_IDS } from '../stack/stack.ts';
import {
  allRequiredChecksPassed,
  DOCTOR_SCOPE_NOTICE,
  evaluateDashboardProbe,
  evaluateDockerV2Probe,
  evaluateNpmPingProbe,
} from './doctor.ts';
import {
  analyzeMigrationUpgrade,
  evaluateRollbackCompatibility,
  evaluateUpgradeEligibility,
  findInterruptedMigrationProgress,
} from './migrations.ts';
import { assertSafePlan } from './plan-safety.ts';
import { classifyVersionTransition, compareSemVer } from './semver.ts';
import {
  assertNoSecretsInArgv,
  assertRequiredSecretsSupplied,
  diffEffectiveSettings,
  mergeEffectiveSettings,
  providerCallbackUrls,
  validateDeploymentSettings,
} from './settings.ts';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);

function makeManifest(
  version: string,
  migrations: ReadonlyArray<ManifestMigration>,
  minimumCompatibleVersion = '0.1.0',
): ReleaseManifest {
  return {
    schemaVersion: 1,
    packageName: '@tarlane/cli',
    releaseVersion: version,
    compatibilityDate: '2026-12-03',
    minimumCompatibleVersion,
    rollbackFloorVersion: '0.1.0',
    entrypoints: {
      npm: { path: 'artifacts/workers/npm/index.js', sha256: SHA_A },
      docker: { path: 'artifacts/workers/docker/index.js', sha256: SHA_A },
      webServer: { path: 'artifacts/workers/web/server/server.js', sha256: SHA_A },
      webAssetsDir: { path: 'artifacts/workers/web/client', fileCount: 1, manifestSha256: SHA_A },
    },
    migrationsDir: 'artifacts/migrations',
    migrations: [...migrations],
  };
}

describe('semver policy', () => {
  it.effect('compares numeric minor/patch versions accurately instead of lexicographically', () =>
    Effect.gen(function* () {
      expect(yield* compareSemVer('0.2.0', '0.10.0')).toBe(-1);
      expect(yield* compareSemVer('1.10.0', '1.2.9')).toBe(1);
      expect(yield* compareSemVer('1.0.0-alpha.2', '1.0.0-alpha.10')).toBe(-1);
      expect(yield* compareSemVer('1.0.0-rc.1', '1.0.0')).toBe(-1);
      expect(yield* classifyVersionTransition('0.1.0', '0.2.0')).toBe('upgrade');
      expect(yield* classifyVersionTransition('0.2.0', '0.2.0')).toBe('same');
      expect(yield* classifyVersionTransition('0.10.0', '0.2.0')).toBe('downgrade');
    }),
  );

  it.effect('rejects malformed versions', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(compareSemVer('not-a-semver', '0.1.0'));
      expect(error.reason).toBe('state_unknown_release');
    }),
  );
});

describe('migration and upgrade/rollback compatibility policy', () => {
  const m1: ManifestMigration = {
    name: '20260505090502_initial.sql',
    sha256: SHA_A,
    breakingForOlderCode: false,
    summary: 'initial schema',
  };
  const m2Breaking: ManifestMigration = {
    name: '20261028100000_workloads.sql',
    sha256: SHA_B,
    breakingForOlderCode: true,
    summary: 'workloads table rebuild and drop legacy table',
  };
  const m3Additive: ManifestMigration = {
    name: '20261212220000_publish_cleanup_indexes.sql',
    sha256: SHA_C,
    breakingForOlderCode: false,
    summary: 'cleanup indexes',
  };

  it.effect('detects additive and breaking pending migrations on linear prefix', () =>
    Effect.gen(function* () {
      const breaking = yield* analyzeMigrationUpgrade(
        [{ name: m1.name, sha256: m1.sha256 }],
        [m1, m2Breaking, m3Additive],
      );
      expect(breaking.pending.map((m) => m.name)).toEqual([m2Breaking.name, m3Additive.name]);
      expect(breaking.breakingPending.map((m) => m.name)).toEqual([m2Breaking.name]);
      expect(breaking.risk).toBe('breaking_maintenance_required');
      expect(breaking.maintenanceNotice).toContain(m2Breaking.name);

      const additive = yield* analyzeMigrationUpgrade(
        [
          { name: m1.name, sha256: m1.sha256 },
          { name: m2Breaking.name, sha256: m2Breaking.sha256 },
        ],
        [m1, m2Breaking, m3Additive],
      );
      expect(additive.risk).toBe('additive');
      expect(additive.breakingPending).toEqual([]);
    }),
  );

  it.effect('rejects rewritten applied migrations and installed schemas ahead of release', () =>
    Effect.gen(function* () {
      const rewritten = yield* Effect.flip(
        analyzeMigrationUpgrade([{ name: m1.name, sha256: SHA_C }], [m1, m2Breaking]),
      );
      expect(rewritten.reason).toBe('upgrade_blocked');
      expect(rewritten.message).toContain('digest');

      const ahead = yield* Effect.flip(
        analyzeMigrationUpgrade(
          [
            { name: m1.name, sha256: m1.sha256 },
            { name: m2Breaking.name, sha256: m2Breaking.sha256 },
          ],
          [m1],
        ),
      );
      expect(ahead.reason).toBe('upgrade_blocked');
    }),
  );

  it.effect('blocks downgrades and versions below minimumCompatibleVersion', () =>
    Effect.gen(function* () {
      const manifest = makeManifest('0.2.0', [m1], '0.1.5');
      const downgrade = yield* Effect.flip(evaluateUpgradeEligibility('0.3.0', manifest));
      expect(downgrade.reason).toBe('downgrade_blocked');
      expect(downgrade.guidance).toContain('rollback');

      const tooOld = yield* Effect.flip(evaluateUpgradeEligibility('0.1.0', manifest));
      expect(tooOld.reason).toBe('upgrade_blocked');
      expect(tooOld.message).toContain('0.1.5');
    }),
  );

  it.effect(
    'blocks rollback across breaking or unknown migrations and allows compatible rollback',
    () =>
      Effect.gen(function* () {
        const targetManifest = makeManifest('0.1.0', [m1]);
        const crossedBreaking = yield* Effect.flip(
          evaluateRollbackCompatibility({
            currentReleaseVersion: '0.2.0',
            currentMigrations: [
              { name: m1.name, sha256: m1.sha256 },
              { name: m2Breaking.name, sha256: m2Breaking.sha256 },
            ],
            targetManifest,
            recordReleaseVersion: '0.1.0',
            recordMigrations: [{ name: m1.name, sha256: m1.sha256 }],
          }),
        );
        expect(crossedBreaking.reason).toBe('rollback_blocked');
        expect(crossedBreaking.message).toContain(m2Breaking.name);
        expect(crossedBreaking.guidance).toContain('repairing forward');

        const compatible = yield* evaluateRollbackCompatibility({
          currentReleaseVersion: '0.1.1',
          currentMigrations: [{ name: m1.name, sha256: m1.sha256 }],
          targetManifest,
          recordReleaseVersion: '0.1.0',
          recordMigrations: [{ name: m1.name, sha256: m1.sha256 }],
        });
        expect(compatible.safeForCodeRollback).toBe(true);
      }),
  );

  describe('interrupted migration progress', () => {
    const release = [m1, m2Breaking, m3Additive];
    const applied = release.map(({ name, sha256 }) => ({ name, sha256 }));

    /**
     * Compares a record holding the first migration with the first `live` release migrations, while
     * the persisted D1 row lists the first `persisted` ones.
     */
    function findProgress(
      live: number,
      persisted: number,
      phase: MigrationStateEvidence['phase'],
      evidence?: Partial<MigrationStateEvidence>,
    ) {
      return findInterruptedMigrationProgress({
        record: {
          schemaVersion: 1,
          releaseVersion: '0.1.0',
          manifestSchemaVersion: 1,
          stackName: 'Tarlane',
          stage: 'prod',
          accountId: 'account-a',
          urls: { web: 'https://w', npmRegistry: 'https://n', dockerRegistry: 'https://d' },
          resources: {
            databaseId: 'db-1',
            databaseName: 'db',
            bucketName: 'bucket',
            downloadsDataset: 'downloads',
            npmWorkerName: 'npm',
            dockerWorkerName: 'docker',
            webWorkerName: 'web',
          },
          settings: DEFAULT_EFFECTIVE_SETTINGS,
          migrations: applied.slice(0, 1),
          enabledProviders: [],
          requiredSecrets: [],
          onboarding: {
            status: 'configured',
            domainMode: 'workers_dev',
            adminSeedConfigured: true,
          },
        },
        liveMigrations: applied.slice(0, live),
        releaseMigrations: release,
        evidence: {
          databaseId: 'db-1',
          accountId: 'ACCOUNT-A',
          phase,
          migrationHashes: Object.fromEntries(
            applied.slice(0, persisted).map((entry) => [entry.name, entry.sha256.toUpperCase()]),
          ),
          ...evidence,
        },
      })?.map((entry) => entry.name);
    }

    it('returns the migrations added after the record', () => {
      expect(findProgress(3, 3, 'settled')).toEqual([m2Breaking.name, m3Additive.name]);
      expect(findProgress(2, 1, 'updating')).toEqual([m2Breaking.name]);
      expect(findProgress(3, 2, 'updating')).toEqual([m2Breaking.name, m3Additive.name]);
    });

    it('rejects evidence that does not explain the live history', () => {
      expect(findProgress(1, 1, 'settled')).toBeUndefined();
      expect(findProgress(3, 2, 'settled')).toBeUndefined();
      expect(findProgress(2, 3, 'settled')).toBeUndefined();
      expect(findProgress(2, 3, 'updating')).toBeUndefined();
      expect(findProgress(2, 0, 'updating')).toBeUndefined();
      expect(findProgress(2, 2, 'settled', { databaseId: 'db-2' })).toBeUndefined();
      expect(findProgress(2, 2, 'settled', { accountId: 'account-b' })).toBeUndefined();
    });
  });
});

describe('plan safety policy', () => {
  const safeUpdatePlan: EvaluatedPlan = {
    stackName: 'Tarlane',
    stage: 'prod',
    summary: {
      create: 0,
      update: 3,
      adopted: 0,
      replace: 0,
      delete: 0,
      orphaned: 0,
      run: 0,
      noop: 4,
    },
    resources: [
      {
        logicalId: TARLANE_LOGICAL_IDS.database,
        resourceType: 'Cloudflare.D1Database',
        action: 'noop',
      },
      {
        logicalId: TARLANE_LOGICAL_IDS.bucket,
        resourceType: 'Cloudflare.R2.Bucket',
        action: 'noop',
      },
      { logicalId: TARLANE_LOGICAL_IDS.web, resourceType: 'Cloudflare.Worker', action: 'update' },
    ],
    stateFingerprint: 'fp-1',
  };

  it.effect(
    'allows clean in-place updates and blocks replacement, deletion, unplanned persistent create, critical binding changes and stale plans',
    () =>
      Effect.gen(function* () {
        yield* assertSafePlan({
          plan: safeUpdatePlan,
          isExistingDeployment: true,
          expectedStateFingerprint: 'fp-1',
        });

        const replaceErr = yield* Effect.flip(
          assertSafePlan({
            plan: {
              ...safeUpdatePlan,
              summary: { ...safeUpdatePlan.summary, replace: 1 },
              resources: [
                {
                  logicalId: TARLANE_LOGICAL_IDS.database,
                  resourceType: 'Cloudflare.D1Database',
                  action: 'replace',
                },
              ],
            },
            isExistingDeployment: true,
          }),
        );
        expect(replaceErr.reason).toBe('safety_blocked');
        expect(replaceErr.message).toContain('Registry');

        const unplannedCreate = yield* Effect.flip(
          assertSafePlan({
            plan: {
              ...safeUpdatePlan,
              summary: { ...safeUpdatePlan.summary, create: 1 },
              resources: [
                {
                  logicalId: TARLANE_LOGICAL_IDS.bucket,
                  resourceType: 'Cloudflare.R2.Bucket',
                  action: 'create',
                },
              ],
            },
            isExistingDeployment: true,
          }),
        );
        expect(unplannedCreate.reason).toBe('safety_blocked');

        const bindingErr = yield* Effect.flip(
          assertSafePlan({
            plan: {
              ...safeUpdatePlan,
              resources: [
                {
                  logicalId: TARLANE_LOGICAL_IDS.npmRegistry,
                  resourceType: 'Cloudflare.Worker',
                  action: 'update',
                  changedBindings: ['DB'],
                },
              ],
            },
            isExistingDeployment: true,
          }),
        );
        expect(bindingErr.reason).toBe('safety_blocked');
        expect(bindingErr.message).toContain('DB');

        const staleErr = yield* Effect.flip(
          assertSafePlan({
            plan: safeUpdatePlan,
            isExistingDeployment: true,
            expectedStateFingerprint: 'fp-older',
          }),
        );
        expect(staleErr.reason).toBe('safety_blocked');
        expect(staleErr.message).toContain('concurrent or stale');
      }),
  );
});

describe('settings, secrets, and doctor policies', () => {
  it.effect('requires an account ID with the analytics token, but not the reverse', () =>
    Effect.gen(function* () {
      const token = new Map([['ANALYTICS_API_TOKEN', Redacted.make('token')]]);
      const unpaired = { ...DEFAULT_EFFECTIVE_SETTINGS, analyticsApiTokenConfigured: true };
      const error = yield* Effect.flip(validateDeploymentSettings('prod', unpaired, token));
      expect(error.reason).toBe('validation_failed');
      expect(error.message).toContain('cloudflareAccountId');

      const cloudflareAccountId = '0123456789abcdef0123456789abcdef';
      yield* validateDeploymentSettings('prod', { ...unpaired, cloudflareAccountId }, token);
      yield* validateDeploymentSettings(
        'prod',
        { ...DEFAULT_EFFECTIVE_SETTINGS, cloudflareAccountId },
        new Map(),
      );
    }),
  );

  it.effect(
    'rejects secrets in argv, invalid domains, mismatched domain stage, and missing required secrets',
    () =>
      Effect.gen(function* () {
        const argvErr = yield* Effect.flip(
          assertNoSecretsInArgv(['deploy', '--github-client-secret=super-secret']),
        );
        expect(argvErr.reason).toBe('secret_in_argv');

        const badDomain = yield* Effect.flip(
          validateDeploymentSettings(
            'prod',
            { ...DEFAULT_EFFECTIVE_SETTINGS, webDomain: 'not a valid domain/path' },
            new Map(),
          ),
        );
        expect(badDomain.reason).toBe('validation_failed');

        const wrongStage = yield* Effect.flip(
          validateDeploymentSettings(
            'staging',
            {
              ...DEFAULT_EFFECTIVE_SETTINGS,
              webDomain: 'tarlane.example.com',
              domainStage: 'prod',
            },
            new Map(),
          ),
        );
        expect(wrongStage.reason).toBe('validation_failed');
        expect(wrongStage.message).toContain('Custom domains belong to stage "prod"');

        const missingSecret = yield* Effect.flip(
          assertRequiredSecretsSupplied({
            previousRequiredSecrets: ['GITHUB_CLIENT_SECRET', 'NPM_SIGNING_PRIVATE_KEY'],
            desiredRequiredSecrets: ['GITHUB_CLIENT_SECRET'],
            suppliedSecrets: new Map([['GITHUB_CLIENT_SECRET', Redacted.make('gh-secret')]]),
          }),
        );
        expect(missingSecret.reason).toBe('secret_missing');
        expect(missingSecret.message).toContain('NPM_SIGNING_PRIVATE_KEY');
      }),
  );

  it('preserves unedited non-default settings and calls out OIDC audience and callback impacts', () => {
    const base = {
      ...DEFAULT_EFFECTIVE_SETTINGS,
      webDomain: 'dash.example.com',
      npmDomain: 'npm.example.com',
      dockerDomain: 'docker.example.com',
      domainStage: 'prod',
      registryRequireAuth: false,
      dockerEnableDelete: true,
      privateNotFoundMode: 'reveal' as const,
      sessionIdleLifetimeSeconds: 1200,
      sessionAbsoluteLifetimeSeconds: 7200,
    };
    const merged = mergeEffectiveSettings(base, {
      webDomain: 'dash2.example.com',
      npmDomain: 'npm2.example.com',
    });
    expect(merged.registryRequireAuth).toBe(false);
    expect(merged.dockerEnableDelete).toBe(true);
    expect(merged.privateNotFoundMode).toBe('reveal');
    expect(merged.sessionIdleLifetimeSeconds).toBe(1200);
    expect(merged.sessionAbsoluteLifetimeSeconds).toBe(7200);

    const diff = diffEffectiveSettings(base, merged);
    expect(diff.changes.map((c) => c.field)).toEqual(['npmDomain', 'webDomain']);
    expect(diff.impactNotices.some((line) => line.includes('OIDC audience'))).toBe(true);
    expect(diff.impactNotices.some((line) => line.includes('callback URLs'))).toBe(true);
    expect(providerCallbackUrls('dash2.example.com').okta).toBe(
      'https://dash2.example.com/api/auth/okta/callback',
    );
  });

  it('enforces exact doctor contracts for private and public endpoints', () => {
    expect(DOCTOR_SCOPE_NOTICE).toContain('NOT an end-to-end');

    const okWeb = evaluateDashboardProbe({
      url: 'https://dash.test/login',
      status: 200,
      headers: {},
      body: '<html>login</html>',
    });
    const okPrivateNpm = evaluateNpmPingProbe(
      {
        url: 'https://npm.test/-/ping',
        status: 401,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'E_AUTH_REQUIRED', error: 'auth required' }),
      },
      true,
    );
    const badPrivateNpm = evaluateNpmPingProbe(
      {
        url: 'https://npm.test/-/ping',
        status: 401,
        headers: {},
        body: JSON.stringify({ code: 'SOMETHING_ELSE' }),
      },
      true,
    );
    const okPublicNpm = evaluateNpmPingProbe(
      { url: 'https://npm.test/-/ping', status: 200, headers: {}, body: '{"ok":true}' },
      false,
    );
    const okPrivateDocker = evaluateDockerV2Probe(
      {
        url: 'https://docker.test/v2/',
        status: 401,
        headers: {
          'www-authenticate': 'Bearer realm="https://docker.test/v2/token",service="docker.test"',
        },
        body: '{}',
      },
      true,
    );
    const badPrivateDocker = evaluateDockerV2Probe(
      { url: 'https://docker.test/v2/', status: 401, headers: {}, body: '{}' },
      true,
    );

    expect(allRequiredChecksPassed([okWeb, okPrivateNpm, okPrivateDocker])).toBe(true);
    expect(okPublicNpm.status).toBe('pass');
    expect(badPrivateNpm.status).toBe('fail');
    expect(badPrivateDocker.status).toBe('fail');
  });
});

describe('ReleaseLoader integrity verification', () => {
  it.effect('validates packaged release digests and fails on tampered files or unsafe paths', () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), 'tarlane-release-test-'));
      try {
        mkdirSync(join(root, 'artifacts/workers/npm'), { recursive: true });
        mkdirSync(join(root, 'artifacts/workers/docker'), { recursive: true });
        mkdirSync(join(root, 'artifacts/workers/web/server'), { recursive: true });
        mkdirSync(join(root, 'artifacts/workers/web/client'), { recursive: true });
        mkdirSync(join(root, 'artifacts/migrations'), { recursive: true });

        const npmBytes = new TextEncoder().encode(
          'export default { fetch() { return new Response("npm"); } };',
        );
        const dockerBytes = new TextEncoder().encode(
          'export default { fetch() { return new Response("docker"); } };',
        );
        const webBytes = new TextEncoder().encode(
          'export default { fetch() { return new Response("web"); } };',
        );
        const assetBytes = new TextEncoder().encode('console.log("asset");');
        const sqlBytes = new TextEncoder().encode('CREATE TABLE test_t (id TEXT PRIMARY KEY);');

        writeFileSync(join(root, 'artifacts/workers/npm/index.js'), npmBytes);
        writeFileSync(join(root, 'artifacts/workers/docker/index.js'), dockerBytes);
        writeFileSync(join(root, 'artifacts/workers/web/server/server.js'), webBytes);
        writeFileSync(join(root, 'artifacts/workers/web/client/dashboard.js'), assetBytes);
        writeFileSync(join(root, 'artifacts/migrations/20260505090502_initial.sql'), sqlBytes);

        const assetManifestSha = sha256Hex(
          new TextEncoder().encode(`dashboard.js:${sha256Hex(assetBytes)}`),
        );
        const manifest: ReleaseManifest = {
          schemaVersion: 1,
          packageName: '@tarlane/cli',
          releaseVersion: '0.1.0',
          compatibilityDate: '2026-12-03',
          minimumCompatibleVersion: '0.1.0',
          rollbackFloorVersion: '0.1.0',
          entrypoints: {
            npm: { path: 'artifacts/workers/npm/index.js', sha256: sha256Hex(npmBytes) },
            docker: { path: 'artifacts/workers/docker/index.js', sha256: sha256Hex(dockerBytes) },
            webServer: {
              path: 'artifacts/workers/web/server/server.js',
              sha256: sha256Hex(webBytes),
            },
            webAssetsDir: {
              path: 'artifacts/workers/web/client',
              fileCount: 1,
              manifestSha256: assetManifestSha,
            },
          },
          migrationsDir: 'artifacts/migrations',
          migrations: [
            {
              name: '20260505090502_initial.sql',
              sha256: sha256Hex(sqlBytes),
              breakingForOlderCode: false,
              summary: 'initial',
            },
          ],
        };
        writeFileSync(
          join(root, 'release-manifest.json'),
          yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(manifest),
        );

        const loaderLayer = ReleaseLoader.layerLive(root).pipe(
          Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
        );
        const loaded = yield* Effect.gen(function* () {
          const loader = yield* ReleaseLoader;
          return yield* loader.loadRelease;
        }).pipe(Effect.provide(loaderLayer));
        expect(loaded.manifest.releaseVersion).toBe('0.1.0');
        expect(loaded.target.npmMain).toContain('artifacts/workers/npm/index.js');

        // Tamper with a migration SQL file -> must fail integrity check.
        writeFileSync(
          join(root, 'artifacts/migrations/20260505090502_initial.sql'),
          'DROP TABLE x;',
        );
        const tampered = yield* Effect.flip(
          Effect.gen(function* () {
            const loader = yield* ReleaseLoader;
            return yield* loader.loadRelease;
          }).pipe(Effect.provide(loaderLayer)),
        );
        expect(tampered.reason).toBe('release_integrity_failed');

        // Unsafe path traversal -> must fail integrity check.
        writeFileSync(
          join(root, 'release-manifest.json'),
          yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
            ...manifest,
            entrypoints: {
              ...manifest.entrypoints,
              npm: { path: '../outside.js', sha256: sha256Hex(npmBytes) },
            },
          }),
        );
        const traversal = yield* Effect.flip(
          Effect.gen(function* () {
            const loader = yield* ReleaseLoader;
            return yield* loader.loadRelease;
          }).pipe(Effect.provide(loaderLayer)),
        );
        expect(traversal.reason).toBe('release_integrity_failed');
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    }),
  );
});

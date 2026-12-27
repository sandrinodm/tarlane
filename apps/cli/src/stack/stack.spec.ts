import { describe, expect, it } from '@effect/vitest';
import * as Alchemist from 'alchemy/Alchemist';
import * as AlchemistOperations from 'alchemy/Alchemist/Operations';
import * as State from 'alchemy/State';
import { ConfigProvider, Effect, Exit, Layer, Logger } from 'effect';
import { MinimumLogLevel } from 'effect/References';

import type { TarlanePackagedTarget } from './stack.ts';

import { settingsForStage } from './config/settings.ts';
import {
  createTarlaneStack,
  effectiveSettingsSnapshot,
  enabledLoginProviders,
  requiredSecretNames,
  TARLANE_DEPLOYMENT_RECORD_SCHEMA_VERSION,
  TARLANE_LOGICAL_IDS,
  TARLANE_STACK_NAME,
} from './stack.ts';

const PACKAGED_TARGET: TarlanePackagedTarget = {
  mode: 'packaged',
  releaseVersion: '0.1.0',
  manifestSchemaVersion: 1,
  migrationsDir: '/opt/tarlane/artifacts/migrations',
  npmMain: '/opt/tarlane/artifacts/workers/npm/index.js',
  dockerMain: '/opt/tarlane/artifacts/workers/docker/index.js',
  webMain: '/opt/tarlane/artifacts/workers/web/server/server.js',
  webAssetsDir: '/opt/tarlane/artifacts/workers/web/client',
  migrations: [{ name: '20260505090502_initial.sql', sha256: 'a'.repeat(64) }],
};

const SAVED_URLS = { web: 'https://w', npmRegistry: 'https://n', dockerRegistry: 'https://d' };

/**
 * Builds the stack for stage `prod` with the given output already saved for that stage.
 */
function buildWithSavedOutput(params: {
  readonly output: unknown;
  readonly target?: TarlanePackagedTarget;
  readonly dev?: boolean;
}) {
  const stack = createTarlaneStack({
    target: params.target,
    state: State.inMemoryState({}, { [TARLANE_STACK_NAME]: { prod: params.output } }),
    isolatedEnv: {},
  });
  return Effect.runPromiseExit(
    Effect.scoped(
      AlchemistOperations.buildStack(stack, {
        stage: 'prod',
        updateStateStore: false,
        dev: params.dev ?? false,
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(Alchemist.layer(), Logger.layer([]), Layer.succeed(MinimumLogLevel, 'None')),
      ),
    ),
  );
}

describe('source tree stacks', () => {
  it.each([
    ['nothing', undefined],
    ['a CLI record', { ...SAVED_URLS, tarlane: { schemaVersion: 1 } }],
  ])('refuses to deploy to Cloudflare with %s saved', async (_label, output) => {
    const exit = await buildWithSavedOutput({ output });
    const error = String(Exit.isFailure(exit) ? exit.cause : '');
    expect(error).toContain('The source tree only runs locally with `pnpm dev`');
  });

  it('runs for local development', async () => {
    const exit = await buildWithSavedOutput({ output: undefined, dev: true });
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('does not restrict packaged CLI deployments', async () => {
    const exit = await buildWithSavedOutput({
      output: { ...SAVED_URLS, tarlane: { schemaVersion: 1 } },
      target: PACKAGED_TARGET,
    });
    expect(Exit.isSuccess(exit)).toBe(true);
  });
});

describe('deleting a stage', () => {
  it('plans every saved resource of a failed install without running the program', async () => {
    const bucket: State.ResourceState = {
      kind: 'resource',
      resourceType: 'Cloudflare.R2.Bucket',
      fqn: TARLANE_LOGICAL_IDS.bucket,
      logicalId: TARLANE_LOGICAL_IDS.bucket,
      namespace: undefined,
      instanceId: 'instance',
      providerVersion: 0,
      status: 'created',
      downstream: [],
      bindings: [],
      props: {},
      attr: { bucketName: 'artifacts', accountId: 'account' },
    };
    const stack = createTarlaneStack({
      state: State.inMemoryState({ [TARLANE_STACK_NAME]: { prod: { [bucket.fqn]: bucket } } }),
      isolatedEnv: {},
    });
    const plan = await Effect.runPromise(
      Effect.scoped(Alchemist.plan({ stack, operation: 'destroy', stage: 'prod' })).pipe(
        Effect.provide(
          Layer.mergeAll(
            Alchemist.layer(),
            Logger.layer([]),
            Layer.succeed(MinimumLogLevel, 'None'),
          ),
        ),
      ),
    );
    expect(plan.resources.map(({ logicalId, action }) => [logicalId, action])).toEqual([
      [TARLANE_LOGICAL_IDS.bucket, 'delete'],
    ]);
  });
});

describe('createTarlaneStack', () => {
  it('constructs source and packaged stacks with identical stack identity and layers', () => {
    const sourceStack = createTarlaneStack();
    const packagedStack = createTarlaneStack({ target: PACKAGED_TARGET });

    expect(Effect.isEffect(sourceStack)).toBe(true);
    expect(Effect.isEffect(packagedStack)).toBe(true);
    expect(sourceStack.stackName).toBe(TARLANE_STACK_NAME);
    expect(packagedStack.stackName).toBe(TARLANE_STACK_NAME);
    expect(Layer.isLayer(sourceStack.providers)).toBe(true);
    expect(Layer.isLayer(sourceStack.state)).toBe(true);
    expect(Layer.isLayer(packagedStack.providers)).toBe(true);
    expect(Layer.isLayer(packagedStack.state)).toBe(true);
  });

  it('keeps the canonical logical resource identifiers stable', () => {
    expect(TARLANE_LOGICAL_IDS).toEqual({
      database: 'Registry',
      bucket: 'Artifacts',
      oidcReplayHashSecret: 'OidcReplayHashSecret',
      downloads: 'NpmDownloads',
      sessionSecret: 'SessionSecret',
      npmRegistry: 'NpmRegistry',
      dockerRegistry: 'DockerRegistry',
      web: 'Web',
      seedAdminUser: 'SeedAdminUser',
    });
    expect(TARLANE_DEPLOYMENT_RECORD_SCHEMA_VERSION).toBe(1);
  });

  it('derives enabled login providers, required secret names and a secret-free settings snapshot', async () => {
    const canarySecret = 'canary-secret-value-never-persist-987654321';
    const env = new Map<string, string>([
      ['TARLANE_WEB_DOMAIN', 'tarlane.example.com'],
      ['TARLANE_NPM_DOMAIN', 'npm.tarlane.example.com'],
      ['TARLANE_DOCKER_DOMAIN', 'docker.tarlane.example.com'],
      ['TARLANE_DOMAIN_STAGE', 'prod'],
      ['TARLANE_ADMIN_EMAIL', 'admin@example.com'],
      ['REGISTRY_REQUIRE_AUTH', 'false'],
      ['DOCKER_REQUIRE_AUTH', 'true'],
      ['DOCKER_ENABLE_DELETE', 'true'],
      ['PRIVATE_NOT_FOUND_MODE', 'reveal'],
      ['LOG_LEVEL', 'debug'],
      ['SESSION_IDLE_LIFETIME_SECONDS', '900'],
      ['SESSION_ABSOLUTE_LIFETIME_SECONDS', '7200'],
      ['GITHUB_CLIENT_ID', 'gh-client-123'],
      ['GITHUB_CLIENT_SECRET', canarySecret],
      ['OKTA_ISSUER', 'https://acme.okta.com/oauth2/default'],
      ['OKTA_CLIENT_ID', 'okta-client-456'],
      ['OKTA_CLIENT_SECRET', canarySecret],
      ['NPM_SIGNING_PRIVATE_KEY', canarySecret],
      ['TRUSTED_PUBLISHING_GITHUB_TOKEN', canarySecret],
    ]);
    const settings = await Effect.runPromise(
      settingsForStage('prod').pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(Object.fromEntries(env)))),
      ),
    );
    expect(enabledLoginProviders(settings)).toEqual(['github', 'okta']);
    expect(requiredSecretNames(settings)).toEqual([
      'GITHUB_CLIENT_SECRET',
      'NPM_SIGNING_PRIVATE_KEY',
      'OKTA_CLIENT_SECRET',
      'TRUSTED_PUBLISHING_GITHUB_TOKEN',
    ]);

    const snapshot = effectiveSettingsSnapshot(settings, 'prod');
    expect(snapshot).toMatchObject({
      webDomain: 'tarlane.example.com',
      npmDomain: 'npm.tarlane.example.com',
      dockerDomain: 'docker.tarlane.example.com',
      domainStage: 'prod',
      registryRequireAuth: false,
      dockerRequireAuth: true,
      dockerEnableDelete: true,
      privateNotFoundMode: 'reveal',
      logLevel: 'debug',
      sessionIdleLifetimeSeconds: 900,
      sessionAbsoluteLifetimeSeconds: 7200,
      adminEmail: 'admin@example.com',
      githubClientId: 'gh-client-123',
      oktaIssuer: 'https://acme.okta.com/oauth2/default',
      oktaClientId: 'okta-client-456',
    });
    expect(JSON.stringify(snapshot)).not.toContain(canarySecret);
  });

  it('evaluates isolated packaged stack settings over conflicting process environment without leaking secrets', async () => {
    const canarySecret = 'gh-secret-canary-do-not-leak-012345';
    const previousEnv = {
      TARLANE_WEB_DOMAIN: process.env.TARLANE_WEB_DOMAIN,
      TARLANE_DOMAIN_STAGE: process.env.TARLANE_DOMAIN_STAGE,
      DOCKER_ENABLE_DELETE: process.env.DOCKER_ENABLE_DELETE,
      TARLANE_ADMIN_EMAIL: process.env.TARLANE_ADMIN_EMAIL,
      GITHUB_CLIENT_ID: process.env.GITHUB_CLIENT_ID,
      NPM_SIGNING_PRIVATE_KEY: process.env.NPM_SIGNING_PRIVATE_KEY,
    };
    process.env.TARLANE_WEB_DOMAIN = 'ambient-conflict.invalid';
    process.env.TARLANE_DOMAIN_STAGE = 'ambient-stage';
    process.env.DOCKER_ENABLE_DELETE = 'true';
    process.env.TARLANE_ADMIN_EMAIL = 'wrong-ambient@invalid.example';
    process.env.GITHUB_CLIENT_ID = 'wrong-ambient-gh-id';
    process.env.NPM_SIGNING_PRIVATE_KEY = 'ambient-signing-key-must-not-activate';

    try {
      const isolatedStack = createTarlaneStack({
        target: PACKAGED_TARGET,
        state: State.inMemoryState(),
        isolatedEnv: {
          LOG_LEVEL: 'info',
          TARLANE_WEB_DOMAIN: 'wizard.example.org',
          TARLANE_DOMAIN_STAGE: 'staging',
          TARLANE_ADMIN_EMAIL: 'admin@wizard.example.org',
          REGISTRY_REQUIRE_AUTH: 'true',
          DOCKER_REQUIRE_AUTH: 'true',
          DOCKER_ENABLE_DELETE: 'false',
          PRIVATE_NOT_FOUND_MODE: 'hide',
          GITHUB_CLIENT_ID: 'gh-wizard-client',
          GITHUB_CLIENT_SECRET: canarySecret,
          OKTA_UNIVERSAL_LOGOUT_ENABLED: 'false',
          OKTA_UNIVERSAL_LOGOUT_REVOKE_REGISTRY_TOKENS: 'false',
          AUTH0_BACKCHANNEL_LOGOUT_ENABLED: 'false',
        },
      });
      const compiled = await Effect.runPromise(
        Effect.scoped(
          AlchemistOperations.buildStack(isolatedStack, {
            stage: 'staging',
            updateStateStore: false,
          }),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              Alchemist.layer(),
              Logger.layer([]),
              Layer.succeed(MinimumLogLevel, 'None'),
            ),
          ),
        ),
      );
      const output = compiled.stack.output;
      if (!('tarlane' in output)) {
        throw new Error('Expected packaged Tarlane output.');
      }

      expect(output.tarlane.stage).toBe('staging');
      expect(output.tarlane.settings.webDomain).toBe('wizard.example.org');
      expect(output.tarlane.settings.domainStage).toBe('staging');
      expect(output.tarlane.settings.adminEmail).toBe('admin@wizard.example.org');
      expect(output.tarlane.settings.githubClientId).toBe('gh-wizard-client');
      expect(output.tarlane.settings.dockerEnableDelete).toBe(false);
      expect(output.tarlane.enabledProviders).toEqual(['github']);
      expect(output.tarlane.requiredSecrets).toEqual(['GITHUB_CLIENT_SECRET']);
      expect(JSON.stringify(output.tarlane.settings)).not.toContain(canarySecret);
      expect(JSON.stringify(output.tarlane.requiredSecrets)).not.toContain(
        'NPM_SIGNING_PRIVATE_KEY',
      );
    } finally {
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });
});

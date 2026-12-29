import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Installed `@tarlane/cli` package to evaluate, given as the first argument.
 */
const pkgRoot = process.argv[2];

/**
 * Resolves modules the way the installed package does, not from this repository.
 */
const packageRequire = createRequire(join(pkgRoot, 'package.json'));

/**
 * Imports one of the package's own runtime dependencies.
 */
function importDependency(name) {
  return import(pathToFileURL(packageRequire.resolve(name)).href);
}

/**
 * Recognizable secret that must not appear in the deployment record.
 */
const canarySecret = 'gh-secret-clean-install-canary-99182';

/**
 * Loads the package and evaluates its stack with in-memory state. Nothing is deployed.
 */
async function evaluateStack() {
  const { createTarlaneStack, ReleaseLoader } = await import(
    pathToFileURL(join(pkgRoot, 'lib/index.mjs')).href
  );
  const { Effect, Layer, Logger } = await importDependency('effect');
  const { MinimumLogLevel } = await importDependency('effect/References');
  const { NodeFileSystem, NodePath } = await importDependency('@effect/platform-node');
  const Alchemist = await importDependency('alchemy/Alchemist');
  const { buildStack } = await importDependency('alchemy/Alchemist/Operations');
  const { inMemoryState } = await importDependency('alchemy/State');

  // A packaged stack reads only the settings it is given, never the environment around it.
  Object.assign(process.env, {
    TARLANE_WEB_DOMAIN: 'ambient-conflict.invalid',
    TARLANE_DOMAIN_STAGE: 'ambient',
    DOCKER_ENABLE_DELETE: 'true',
    GITHUB_CLIENT_ID: 'ambient-wrong-client',
    NPM_SIGNING_PRIVATE_KEY: 'ambient-signing-key-must-not-activate',
  });

  const release = await Effect.runPromise(
    Effect.gen(function* () {
      const loader = yield* ReleaseLoader;
      return yield* loader.loadRelease;
    }).pipe(
      Effect.provide(
        ReleaseLoader.layerLive().pipe(
          Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
        ),
      ),
    ),
  );
  // The stack as the CLI builds it from answers in its wizard.
  const stack = createTarlaneStack({
    target: release.target,
    state: inMemoryState(),
    isolatedEnv: {
      LOG_LEVEL: 'info',
      TARLANE_WEB_DOMAIN: 'wizard.example.org',
      TARLANE_DOMAIN_STAGE: 'prod',
      TARLANE_ADMIN_EMAIL: 'admin@wizard.example.org',
      REGISTRY_REQUIRE_AUTH: 'true',
      DOCKER_REQUIRE_AUTH: 'true',
      DOCKER_ENABLE_DELETE: 'false',
      PRIVATE_NOT_FOUND_MODE: 'hide',
      GITHUB_CLIENT_ID: 'gh-wizard-id',
      GITHUB_CLIENT_SECRET: canarySecret,
      OKTA_UNIVERSAL_LOGOUT_ENABLED: 'false',
      OKTA_UNIVERSAL_LOGOUT_REVOKE_REGISTRY_TOKENS: 'false',
      AUTH0_BACKCHANNEL_LOGOUT_ENABLED: 'false',
    },
  });
  const compiled = await Effect.runPromise(
    Effect.scoped(buildStack(stack, { stage: 'prod', updateStateStore: false })).pipe(
      Effect.provide(
        Layer.mergeAll(Alchemist.layer(), Logger.layer([]), Layer.succeed(MinimumLogLevel, 'None')),
      ),
    ),
  );
  return { compiled, release, stackName: stack.stackName };
}

// Alchemy and the CLI must share one Effect runtime.
assert.equal(
  createRequire(packageRequire.resolve('@alchemy.run/cloudflare/package.json')).resolve('effect'),
  packageRequire.resolve('effect'),
  'Duplicate effect instances resolved between @tarlane/cli and @alchemy.run/cloudflare',
);

/**
 * The evaluated stack and the release it was built from.
 */
const { compiled, release, stackName } = await evaluateStack();

/**
 * The record that the CLI would save with the stage.
 */
const record = compiled.stack.output?.tarlane;
assert.ok(record, 'The packaged stack did not produce a deployment record');
assert.equal(record.settings.webDomain, 'wizard.example.org');
assert.equal(record.settings.adminEmail, 'admin@wizard.example.org');
assert.equal(record.settings.githubClientId, 'gh-wizard-id');
assert.equal(record.settings.dockerEnableDelete, false);
assert.deepEqual(record.enabledProviders, ['github']);
assert.deepEqual(record.requiredSecrets, ['GITHUB_CLIENT_SECRET']);
assert.ok(!JSON.stringify(record).includes(canarySecret), 'The record contains a secret');
assert.ok(compiled.stack.resources?.Web, 'The stack has no dashboard Worker');

process.stdout.write(
  `PASS evaluated packaged stack with masked secret (${release.manifest.migrations.length} ` +
    `migrations, stack "${stackName}")\n`,
);

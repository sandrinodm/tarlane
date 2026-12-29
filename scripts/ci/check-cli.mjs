import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  runChecked,
  runPackagedStackEval,
  verifyCleanNpmInstall,
  verifyPackagedBinaryCli,
} from './check-cli-eval.mjs';
import { assertNpmPackReport, assertReleaseRepository } from './cli-release.ts';
import { throwIfInterrupted, withWorkDir } from './local-workers.mjs';
import { listFiles, repo } from './repo-files.mjs';
import { checkWorkers } from './worker-runner.mjs';
import { workerTargets } from './worker-targets.mjs';

/**
 * Built publishable `@tarlane/cli` staging directory.
 */
const packageDir = join(repo, 'apps/cli/dist/package');

/**
 * Node `require` helper used to load static JSON manifests without raw `JSON.parse`.
 */
const loadJson = createRequire(import.meta.url);

/**
 * Forbidden path patterns that must never appear inside the packed `@tarlane/cli` tarball.
 */
const FORBIDDEN_TARBALL_PATTERNS = [
  /\.map$/u,
  /(?:^|\/)\.env(?:\.|$)/u,
  /(?:^|\/)\.alchemy(?:\/|$)/u,
  /(?:^|\/)\.wrangler(?:\/|$)/u,
  /\.spec\.[cm]?[jt]sx?$/u,
  /\.test\.[cm]?[jt]sx?$/u,
  /\.log$/u,
  /\.dev\.vars/u,
];

/**
 * Links ONLY the declared runtime dependencies from the workspace offline store into the unpacked
 * tarball's `node_modules`.
 */
function linkDeclaredRuntimeDependencies(unpackedDir, declaredDependencies) {
  const targetNodeModules = join(unpackedDir, 'node_modules');
  mkdirSync(targetNodeModules, { recursive: true });
  const cliNodeModules = join(repo, 'apps/cli/node_modules');

  for (const name of Object.keys(declaredDependencies)) {
    const src = join(cliNodeModules, name);
    if (!existsSync(src)) {
      throw new Error(`Declared runtime dependency "${name}" is missing from ${cliNodeModules}.`);
    }

    const dest = join(targetNodeModules, name);
    mkdirSync(dirname(dest), { recursive: true });
    symlinkSync(src, dest, 'dir');
  }
}

/**
 * Verifies dependency ranges in the published `package.json` contain no workspace/catalog ranges
 * and align `effect` / `@effect/platform-node` with `@alchemy.run/cloudflare`'s `~4.2.0` peer.
 */
function assertPublishableDependencies(dependencies) {
  for (const [dep, range] of Object.entries(dependencies ?? {})) {
    if (
      typeof range !== 'string' ||
      range.startsWith('workspace:') ||
      range.startsWith('catalog:') ||
      range.startsWith('file:')
    ) {
      throw new Error(`Dependency "${dep}" has non-publishable range "${String(range)}".`);
    }
  }

  for (const peerAligned of ['effect', '@effect/platform-node']) {
    const range = dependencies?.[peerAligned];
    if (typeof range !== 'string' || !/^~4\.2\.\d+$/u.test(range)) {
      throw new Error(
        `Dependency "${peerAligned}" must use a ~4.2.x range matching @alchemy.run/cloudflare peers (found "${String(range)}").`,
      );
    }
  }
}

/**
 * Verifies that every unpacked file passes the tarball exclusion policy.
 */
function assertNoForbiddenFiles(unpackedDir) {
  const files = listFiles(unpackedDir);
  if (files.length === 0) {
    throw new Error('Unpacked tarball is empty.');
  }

  for (const file of files) {
    for (const forbidden of FORBIDDEN_TARBALL_PATTERNS) {
      if (forbidden.test(file)) {
        throw new Error(`Forbidden file included in packed @tarlane/cli tarball: ${file}`);
      }
    }
  }
}

/**
 * Rejects files that name the checkout they were built in.
 */
function assertNoCheckoutPath(unpackedDir) {
  const leaking = listFiles(unpackedDir).filter((name) =>
    readFileSync(join(unpackedDir, name)).includes(repo),
  );
  if (leaking.length > 0) {
    throw new Error(`Packed files contain the build path ${repo}: ${leaking.join(', ')}`);
  }
}

/**
 * Audits the unpacked tarball's files, `package.json`, shebang, and dependency rules.
 */
function auditUnpackedTarball(unpackedDir, expectedVersion) {
  assertNoForbiddenFiles(unpackedDir);
  assertNoCheckoutPath(unpackedDir);

  const pkg = loadJson(join(unpackedDir, 'package.json'));
  if (pkg.name !== '@tarlane/cli' || pkg.version !== expectedVersion) {
    throw new Error(`Unexpected packed metadata: ${String(pkg.name)}@${String(pkg.version)}.`);
  }

  if (pkg.private === true || pkg.devDependencies !== undefined) {
    throw new Error('Publishable tarball must not be private or include devDependencies.');
  }

  if (pkg.scripts?.postinstall !== undefined || pkg.scripts?.install !== undefined) {
    throw new Error('Publishable tarball must not define install/postinstall scripts.');
  }

  assertReleaseRepository(pkg);
  assertPublishableDependencies(pkg.dependencies);

  const binPath = join(unpackedDir, 'bin/tarlane.mjs');
  if (!readFileSync(binPath, 'utf8').startsWith('#!/usr/bin/env node\n')) {
    throw new Error('Packaged bin/tarlane.mjs must start with #!/usr/bin/env node.');
  }

  if ((statSync(binPath).mode & 0o111) === 0) {
    throw new Error('Packaged bin/tarlane.mjs must be executable.');
  }

  return pkg;
}

/**
 * Loads the unpacked programmatic adapter, verifies release manifest integrity, and evaluates the
 * real compiled `Tarlane` stack with `State.inMemoryState()` and a masked secret.
 */
async function verifyPackagedAdapter(unpackedDir, workDir) {
  runPackagedStackEval({
    pkgRoot: unpackedDir,
    cwd: workDir,
    label: 'packaged stack eval',
  });

  const packagedLib = await import(pathToFileURL(join(unpackedDir, 'lib/index.mjs')).href);
  const { Effect, Layer } = await import(
    pathToFileURL(join(unpackedDir, 'node_modules/effect/dist/index.js')).href
  );
  const { NodeFileSystem, NodePath } = await import(
    pathToFileURL(join(unpackedDir, 'node_modules/@effect/platform-node/dist/index.js')).href
  );
  const loaded = await Effect.runPromise(
    Effect.gen(function* () {
      const loader = yield* packagedLib.ReleaseLoader;
      return yield* loader.loadRelease;
    }).pipe(
      Effect.provide(
        packagedLib.ReleaseLoader.layerLive().pipe(
          Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
        ),
      ),
    ),
  );
  if (!loaded.target.npmMain.includes('unpacked')) {
    throw new Error(`Packaged loader resolved npmMain outside tarball: ${loaded.target.npmMain}`);
  }

  return loaded;
}

/**
 * Has npm read the tarball through the same kind of relative spec the release job publishes. It
 * runs outside the workspace, whose `devEngines` only admit pnpm, and stays offline so the result
 * does not depend on which versions the registry already has.
 */
function verifyNpmReadsTarball({ tarballPath, workDir, emptyHome, sourceVersion }) {
  const packed = runChecked({
    command: 'npm',
    args: [
      'pack',
      `./${relative(workDir, tarballPath)}`,
      '--dry-run',
      '--json',
      '--offline',
      '--ignore-scripts',
      '--no-update-notifier',
    ],
    cwd: workDir,
    label: 'npm pack --dry-run',
    extraEnv: { HOME: emptyHome, npm_config_cache: join(workDir, 'npm-cache') },
  });
  assertNpmPackReport({
    report: packed.stdout,
    tarball: readFileSync(tarballPath),
    version: sourceVersion,
  });
  process.stdout.write('PASS npm reads the local tarball offline\n');
}

/**
 * Reads the path given with `--tarball`, an already packed `@tarlane/cli` to check.
 */
function readTarball() {
  const index = process.argv.indexOf('--tarball');
  if (index === -1) {
    return undefined;
  }

  const tarball = process.argv[index + 1];
  if (tarball === undefined || tarball.startsWith('--') || !existsSync(tarball)) {
    throw new Error('--tarball requires the path of an existing file.');
  }

  return resolve(tarball);
}

/**
 * Builds the package, so the checks never pass on output from older sources. `--no-build` checks
 * the existing build instead.
 */
function preparePackage() {
  if (!process.argv.includes('--no-build')) {
    runChecked({
      command: process.execPath,
      args: [join(repo, 'scripts/ci/build-cli.mjs')],
      cwd: repo,
      label: 'build',
    });
    return;
  }

  if (!existsSync(join(packageDir, 'package.json'))) {
    throw new Error(`--no-build needs a build in ${packageDir}; run \`pnpm build\` first.`);
  }
}

/**
 * Packs the built package, or copies the given tarball, into `packOutDir`.
 */
function prepareTarball(givenTarball, packOutDir) {
  if (givenTarball !== undefined) {
    const copy = join(packOutDir, basename(givenTarball));
    copyFileSync(givenTarball, copy);
    return copy;
  }

  runChecked({
    command: 'pnpm',
    args: ['pack', '--pack-destination', packOutDir],
    cwd: packageDir,
    label: 'pnpm pack',
  });
  const tarballs = readdirSync(packOutDir).filter((file) => file.endsWith('.tgz'));
  if (tarballs.length !== 1) {
    throw new Error(`Expected 1 packed tarball, found ${tarballs.length}.`);
  }

  return join(packOutDir, tarballs[0]);
}

/**
 * End-to-end offline packaging, tarball audit, unrelated-cwd CLI smoke, real in-memory stack
 * evaluation, 3-Worker local boot check, and optional real clean npm install check. Checks
 * `givenTarball` when there is one, so a release tests the exact file it publishes.
 */
async function checkPackage(workDir, givenTarball) {
  const verifyNpmInstall =
    process.argv.includes('--npm-install') || process.env.TARLANE_CLI_VERIFY_NPM_INSTALL === '1';
  const sourceVersion = loadJson(join(repo, 'apps/cli/package.json')).version;
  const packOutDir = join(workDir, 'tarballs');
  const unpackRoot = join(workDir, 'unpacked');
  const unrelatedCwd = join(workDir, 'unrelated-cwd');
  const emptyHome = join(workDir, 'empty-home');
  mkdirSync(packOutDir, { recursive: true });
  mkdirSync(unpackRoot, { recursive: true });
  mkdirSync(unrelatedCwd, { recursive: true });
  mkdirSync(emptyHome, { recursive: true });

  const tarballPath = prepareTarball(givenTarball, packOutDir);
  runChecked({
    command: 'tar',
    args: ['-xzf', tarballPath, '-C', unpackRoot],
    cwd: workDir,
    label: 'untar',
  });
  const unpackedDir = join(unpackRoot, 'package');
  const packedPkg = auditUnpackedTarball(unpackedDir, sourceVersion);
  linkDeclaredRuntimeDependencies(unpackedDir, packedPkg.dependencies);
  process.stdout.write(`PASS tarball audit (${basename(tarballPath)}, version ${sourceVersion})\n`);
  verifyNpmReadsTarball({ tarballPath, workDir, emptyHome, sourceVersion });

  verifyPackagedBinaryCli({
    binPath: join(unpackedDir, 'bin/tarlane.mjs'),
    unrelatedCwd,
    emptyHome,
    sourceVersion,
  });
  const loaded = await verifyPackagedAdapter(unpackedDir, workDir);
  const failed = await checkWorkers(workerTargets(loaded.target), join(workDir, 'workers'));
  if (failed.length > 0) {
    throw new Error(`Packaged Workers failed their check: ${failed.join(', ')}`);
  }

  if (verifyNpmInstall) {
    verifyCleanNpmInstall({ tarballPath, workDir, sourceVersion });
  }

  await throwIfInterrupted();
  process.stdout.write('ALL packaged @tarlane/cli checks passed.\n');
}

/**
 * Tarball to check, read first so a wrong path fails before the build.
 */
const givenTarball = readTarball();
if (givenTarball === undefined) {
  preparePackage();
}

await withWorkDir('tarlane-cli-check-', (workDir) => checkPackage(workDir, givenTarball));

import { compatibility } from '@tarlane/workers/defaults';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { KNOWN_BREAKING_MIGRATIONS } from '../../apps/cli/src/policy/breaking-migrations.ts';
import { buildDashboardWorker } from './dashboard-build.mjs';
import { compareAscii, listFiles, repo } from './repo-files.mjs';

/**
 * Source `@tarlane/cli` workspace directory.
 */
const cliWorkspaceDir = join(repo, 'apps/cli');

/**
 * Clean output directory for the built CLI distribution.
 */
const distRoot = join(cliWorkspaceDir, 'dist');

/**
 * Publishable npm staging directory inside `apps/cli/dist`.
 */
const packageDir = join(distRoot, 'package');

/**
 * Node `require` helper used to load static JSON manifests without raw `JSON.parse`.
 */
const loadJson = createRequire(import.meta.url);

/**
 * Runtime dependencies kept external in the CLI bundle and pinned verbatim in the published
 * `package.json`.
 */
const RUNTIME_DEPENDENCY_NAMES = [
  '@alchemy.run/cloudflare',
  '@effect/platform-node',
  'alchemy',
  'effect',
];

/**
 * Computes lowercase hex SHA-256 of a file.
 */
function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/**
 * Resolves `rolldown`, `rolldown/plugins`, and `@alchemy.run/cloudflare-runtime/rolldown` from the
 * installed Alchemy dependency graph so Worker bundling matches Alchemy's own pipeline.
 */
async function loadBundlerToolchain() {
  const alchemyCloudflare = realpathSync(
    join(repo, 'apps/cli/node_modules/@alchemy.run/cloudflare'),
  );
  const reqFromCf = createRequire(join(alchemyCloudflare, 'package.json'));
  const rolldownEntry = reqFromCf.resolve('rolldown');
  const rolldownDir = dirname(rolldownEntry);
  const rolldown = await import(pathToFileURL(rolldownEntry).href);

  const rolldownPkg = loadJson(join(rolldownDir, '../package.json'));
  const rawPluginsExport = rolldownPkg.exports?.['./plugins'];
  const pluginsExport =
    typeof rawPluginsExport === 'string'
      ? rawPluginsExport
      : (rawPluginsExport?.import ?? './dist/plugins-index.mjs');
  const rolldownPlugins = await import(
    pathToFileURL(resolve(rolldownDir, '..', pluginsExport)).href
  );

  const runtimeDir = join(dirname(alchemyCloudflare), 'cloudflare-runtime');
  const runtimePkg = loadJson(join(runtimeDir, 'package.json'));
  const compatExport = runtimePkg.exports?.['./rolldown']?.import;
  const compatRolldown = compatExport
    ? (await import(pathToFileURL(join(runtimeDir, compatExport)).href)).default
    : undefined;

  return { rolldown, rolldownPlugins, compatRolldown };
}

/**
 * Rebuilds `builtin:esm-external-require` with the active `rolldown` instance when returned by
 * `@alchemy.run/cloudflare-runtime/rolldown`.
 */
function normalizeCompatPlugins(plugins, esmExternalRequirePlugin) {
  if (!Array.isArray(plugins)) {
    return [];
  }

  return plugins.map((plugin) => {
    const optionsDescriptor =
      typeof plugin === 'object' && plugin !== null
        ? Object.getOwnPropertyDescriptor(plugin, '_options')
        : undefined;
    if (
      typeof plugin === 'object' &&
      plugin !== null &&
      plugin.name === 'builtin:esm-external-require' &&
      optionsDescriptor !== undefined &&
      typeof esmExternalRequirePlugin === 'function'
    ) {
      return esmExternalRequirePlugin(optionsDescriptor.value);
    }

    return plugin;
  });
}

/**
 * Bundles one Cloudflare Worker entry module into a standalone runtime-ready ESM file with zero
 * source maps.
 */
async function bundleWorker({ rolldown, rolldownPlugins, compatRolldown, input, outFile }) {
  mkdirSync(dirname(outFile), { recursive: true });
  const compat =
    typeof compatRolldown === 'function'
      ? compatRolldown({
          compatibilityDate: compatibility.date,
          compatibilityFlags: compatibility.flags,
        })
      : { plugins: [], external: [] };
  const compatPlugins = normalizeCompatPlugins(
    compat.plugins,
    rolldownPlugins.esmExternalRequirePlugin,
  );
  const build = await rolldown.rolldown({
    input,
    platform: 'neutral',
    resolve: {
      conditionNames: ['workerd', 'worker', 'browser', 'module', 'import'],
    },
    external: (id) =>
      id === 'cloudflare:workers' ||
      id.startsWith('cloudflare:') ||
      id.startsWith('node:') ||
      (Array.isArray(compat.external) && compat.external.includes(id)),
    plugins: compatPlugins,
  });

  try {
    await build.write({ file: outFile, format: 'esm', sourcemap: false, codeSplitting: false });
  } finally {
    await build.close();
  }
}

/**
 * Bundles one Node CLI entry module, inlining workspace (`@tarlane/*`) code and keeping published
 * npm runtime dependencies external.
 */
async function bundleCliEntry({ rolldown, input, outFile, banner }) {
  mkdirSync(dirname(outFile), { recursive: true });
  const build = await rolldown.rolldown({
    input,
    platform: 'node',
    external: (id) =>
      id.startsWith('node:') ||
      RUNTIME_DEPENDENCY_NAMES.some((dep) => id === dep || id.startsWith(`${dep}/`)),
  });
  const writeOptions = { file: outFile, format: 'esm', sourcemap: false, codeSplitting: false };
  if (banner !== undefined) {
    writeOptions.banner = banner;
  }

  try {
    await build.write(writeOptions);
  } finally {
    await build.close();
  }
}

/**
 * Recursively copies a directory while excluding `.map` source maps.
 */
function copyWithoutMaps(srcDir, destDir) {
  mkdirSync(destDir, { recursive: true });
  for (const rel of listFiles(srcDir)) {
    if (rel.endsWith('.map')) {
      continue;
    }

    const dest = join(destDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(srcDir, rel), dest);
  }
}

/**
 * Makes the checkout path in bundler comments relative, so the package doesn't depend on where it
 * was built. Runs before the release manifest hashes the files.
 */
function stripCheckoutPath(dir) {
  for (const rel of listFiles(dir).filter((name) => name.endsWith('.js'))) {
    const file = join(dir, rel);
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll(`${repo}/`, ''));
  }
}

/**
 * Extracts a concise one-line summary from the leading SQL comment of a migration file.
 */
function summarizeMigration(sqlPath, name) {
  const firstLine = readFileSync(sqlPath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith('--'));
  if (firstLine) {
    return firstLine.replace(/^--+\s*/u, '').slice(0, 120);
  }

  return `Schema migration ${name}`;
}

/**
 * Runtime dependencies whose published distribution uses a tilde range (`~x.y.z`) matching
 * `@alchemy.run/cloudflare`'s `~4.2.0` peer dependency range so npm deduplicates a single `effect`
 * instance across `@tarlane/cli` and `@alchemy.run/cloudflare` (preventing dual `Redacted`
 * registries at runtime).
 */
const TILDE_PEER_ALIGNED_DEPENDENCIES = new Set(['effect', '@effect/platform-node']);

/**
 * Reads the installed version of a runtime dependency from `apps/cli/node_modules`, emitting a
 * compatible tilde range (`~x.y.z`) for Effect peer-aligned packages and exact pins for Alchemy.
 */
function readPublishedDependencyRange(name) {
  const parsed = loadJson(join(cliWorkspaceDir, 'node_modules', name, 'package.json'));
  if (typeof parsed.version !== 'string' || parsed.version.length === 0) {
    throw new Error(`Could not determine installed version for dependency "${name}".`);
  }

  return TILDE_PEER_ALIGNED_DEPENDENCIES.has(name) ? `~${parsed.version}` : parsed.version;
}

/**
 * Copies every original SQL migration into the packaged staging directory and computes metadata.
 */
function stageMigrations(migrationsOutDir) {
  const sourceMigrationsDir = join(repo, 'packages/db/src/migrations');
  mkdirSync(migrationsOutDir, { recursive: true });
  const migrationFiles = readdirSync(sourceMigrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .toSorted(compareAscii);
  if (migrationFiles.length === 0) {
    throw new Error('No SQL migrations found in packages/db/src/migrations.');
  }

  return migrationFiles.map((name) => {
    const dest = join(migrationsOutDir, name);
    cpSync(join(sourceMigrationsDir, name), dest);
    return {
      name,
      sha256: sha256File(dest),
      breakingForOlderCode: KNOWN_BREAKING_MIGRATIONS.has(name),
      summary: summarizeMigration(dest, name),
    };
  });
}

/**
 * Writes `release-manifest.json`, publishable `package.json`, licenses, and README.
 */
function writeReleaseMetadata({
  cliSourcePkg,
  releaseVersion,
  npmOut,
  dockerOut,
  webServerOutDir,
  webClientOutDir,
  migrationEntries,
}) {
  const webAssetFiles = listFiles(webClientOutDir);
  const webAssetsManifestSha = createHash('sha256')
    .update(
      webAssetFiles.map((rel) => `${rel}:${sha256File(join(webClientOutDir, rel))}`).join('\n'),
    )
    .digest('hex');
  const releaseManifest = {
    schemaVersion: 1,
    packageName: '@tarlane/cli',
    releaseVersion,
    compatibilityDate: compatibility.date,
    minimumCompatibleVersion: '0.1.0',
    rollbackFloorVersion: '0.1.0',
    entrypoints: {
      npm: { path: 'artifacts/workers/npm/index.js', sha256: sha256File(npmOut) },
      docker: { path: 'artifacts/workers/docker/index.js', sha256: sha256File(dockerOut) },
      webServer: {
        path: 'artifacts/workers/web/server/server.js',
        sha256: sha256File(join(webServerOutDir, 'server.js')),
      },
      webAssetsDir: {
        path: 'artifacts/workers/web/client',
        fileCount: webAssetFiles.length,
        manifestSha256: webAssetsManifestSha,
      },
    },
    migrationsDir: 'artifacts/migrations',
    migrations: migrationEntries,
  };
  writeFileSync(
    join(packageDir, 'release-manifest.json'),
    `${JSON.stringify(releaseManifest, null, 2)}\n`,
  );

  const publishedDependencies = Object.fromEntries(
    RUNTIME_DEPENDENCY_NAMES.map((name) => [name, readPublishedDependencyRange(name)]),
  );
  const publishablePkg = {
    name: '@tarlane/cli',
    version: releaseVersion,
    description: cliSourcePkg.description,
    license: cliSourcePkg.license ?? 'MIT',
    repository: cliSourcePkg.repository,
    type: 'module',
    bin: { tarlane: './bin/tarlane.mjs' },
    exports: {
      '.': { import: './lib/index.mjs' },
      './release-manifest.json': './release-manifest.json',
    },
    files: [
      'bin',
      'lib',
      'artifacts',
      'release-manifest.json',
      'LICENSE',
      'THIRD_PARTY_NOTICES.md',
      'README.md',
    ],
    dependencies: publishedDependencies,
    engines: cliSourcePkg.engines ?? { node: '^24.11.0 || >=26.0.0' },
    publishConfig: { access: 'public' },
  };
  writeFileSync(join(packageDir, 'package.json'), `${JSON.stringify(publishablePkg, null, 2)}\n`);
  cpSync(join(repo, 'LICENSE'), join(packageDir, 'LICENSE'));
  cpSync(join(repo, 'THIRD_PARTY_NOTICES.md'), join(packageDir, 'THIRD_PARTY_NOTICES.md'));
  cpSync(join(cliWorkspaceDir, 'README.md'), join(packageDir, 'README.md'));
  return webAssetFiles.length;
}

/**
 * Main portable `@tarlane/cli` release build pipeline.
 */
async function main() {
  const cliSourcePkg = loadJson(join(cliWorkspaceDir, 'package.json'));
  const releaseVersion = cliSourcePkg.version;
  if (typeof releaseVersion !== 'string' || releaseVersion.length === 0) {
    throw new Error('apps/cli/package.json must declare a valid version.');
  }

  rmSync(distRoot, { force: true, recursive: true });
  mkdirSync(packageDir, { recursive: true });
  buildDashboardWorker();

  const webServerSrc = join(repo, 'apps/web/dist/server');
  const webClientSrc = join(repo, 'apps/web/dist/client');
  if (!existsSync(join(webServerSrc, 'server.js')) || !existsSync(webClientSrc)) {
    throw new Error(
      'Expected apps/web/dist/server/server.js and apps/web/dist/client after build.',
    );
  }

  const toolchain = await loadBundlerToolchain();
  const npmOut = join(packageDir, 'artifacts/workers/npm/index.js');
  const dockerOut = join(packageDir, 'artifacts/workers/docker/index.js');
  const webServerOutDir = join(packageDir, 'artifacts/workers/web/server');
  const webClientOutDir = join(packageDir, 'artifacts/workers/web/client');

  await bundleWorker({
    ...toolchain,
    input: join(repo, 'apps/npm-registry/src/index.ts'),
    outFile: npmOut,
  });
  await bundleWorker({
    ...toolchain,
    input: join(repo, 'apps/docker-registry/src/index.ts'),
    outFile: dockerOut,
  });
  copyWithoutMaps(webServerSrc, webServerOutDir);
  stripCheckoutPath(webServerOutDir);
  copyWithoutMaps(webClientSrc, webClientOutDir);

  const migrationEntries = stageMigrations(join(packageDir, 'artifacts/migrations'));
  const binOut = join(packageDir, 'bin/tarlane.mjs');
  await bundleCliEntry({
    rolldown: toolchain.rolldown,
    input: join(cliWorkspaceDir, 'src/bin.ts'),
    outFile: binOut,
    banner: '#!/usr/bin/env node',
  });
  chmodSync(binOut, 0o755);

  await bundleCliEntry({
    rolldown: toolchain.rolldown,
    input: join(cliWorkspaceDir, 'src/index.ts'),
    outFile: join(packageDir, 'lib/index.mjs'),
  });

  const webAssetCount = writeReleaseMetadata({
    cliSourcePkg,
    releaseVersion,
    npmOut,
    dockerOut,
    webServerOutDir,
    webClientOutDir,
    migrationEntries,
  });
  process.stdout.write(
    `Built portable @tarlane/cli@${releaseVersion} in ${packageDir} ` +
      `(${migrationEntries.length} migrations, ${webAssetCount} client assets)\n`,
  );
}

await main();

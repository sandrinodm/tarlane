import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Runs a command synchronously and asserts exit code 0.
 */
export function runChecked({ command, args, cwd, label, extraEnv = {} }) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', ...extraEnv },
  });
  if (result.status !== 0) {
    throw new Error(
      `${label} failed (exit ${result.status ?? 1}):\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  return result;
}

/**
 * Evaluates a packaged `@tarlane/cli` root via a clean child Node process.
 */
export function runPackagedStackEval({ pkgRoot, cwd, label, extraEnv = {} }) {
  const res = runChecked({
    command: process.execPath,
    args: [join(import.meta.dirname, 'packaged-stack-eval.mjs'), pkgRoot],
    cwd,
    label,
    extraEnv,
  });
  process.stdout.write(res.stdout);
}

/**
 * Exercises `--version`, `--help`, every subcommand `--help`, secret-flag refusal, and missing-auth
 * visibility from an unrelated empty cwd and clean `HOME`.
 */
export function verifyPackagedBinaryCli({ binPath, unrelatedCwd, emptyHome, sourceVersion }) {
  const cleanEnv = {
    HOME: emptyHome,
    XDG_CONFIG_HOME: join(emptyHome, '.config'),
    CLOUDFLARE_API_TOKEN: '',
    CLOUDFLARE_ACCOUNT_ID: '',
    CLOUDFLARE_API_KEY: '',
    CLOUDFLARE_EMAIL: '',
  };
  const versionRun = runChecked({
    command: binPath,
    args: ['--version'],
    cwd: unrelatedCwd,
    label: 'tarlane --version',
    extraEnv: cleanEnv,
  });
  if (!versionRun.stdout.includes(sourceVersion)) {
    throw new Error(`tarlane --version output did not include "${sourceVersion}".`);
  }

  const helpRun = runChecked({
    command: binPath,
    args: ['--help'],
    cwd: unrelatedCwd,
    label: 'tarlane --help',
    extraEnv: cleanEnv,
  });
  for (const sub of [
    'deploy',
    'status',
    'doctor',
    'configure',
    'upgrade',
    'backup',
    'rollback',
    'destroy',
  ]) {
    if (!helpRun.stdout.includes(sub)) {
      throw new Error(`tarlane --help missing subcommand "${sub}".`);
    }

    runChecked({
      command: binPath,
      args: [sub, '--help'],
      cwd: unrelatedCwd,
      label: `tarlane ${sub} --help`,
      extraEnv: cleanEnv,
    });
  }

  const destroyRun = spawnSync(binPath, ['destroy', '--confirm', 'prod', '--non-interactive'], {
    cwd: unrelatedCwd,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', ...cleanEnv },
  });
  if (destroyRun.status === 0 || destroyRun.stdout.includes('Stage to delete: ')) {
    throw new Error('tarlane destroy must not run without an explicit --stage.');
  }

  if (!destroyRun.stderr.includes('--stage')) {
    throw new Error(`tarlane destroy must name the missing flag (stderr=${destroyRun.stderr}).`);
  }

  const secretRun = spawnSync(binPath, ['deploy', '--github-client-secret=canary'], {
    cwd: unrelatedCwd,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', ...cleanEnv },
  });
  if (secretRun.status === 0 || !secretRun.stderr.includes('secret_in_argv')) {
    throw new Error(
      `Expected non-zero visible secret_in_argv error on stderr (status=${secretRun.status}, stderr=${secretRun.stderr}).`,
    );
  }

  const unauthRun = spawnSync(binPath, ['status'], {
    cwd: unrelatedCwd,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', ...cleanEnv },
  });
  if (unauthRun.status === 0 || !unauthRun.stderr.includes('auth_failed')) {
    throw new Error(
      `Expected non-zero visible auth_failed error in clean HOME (status=${unauthRun.status}, stderr=${unauthRun.stderr}).`,
    );
  }

  if (existsSync(join(unrelatedCwd, '.alchemy'))) {
    throw new Error('tarlane must not create .alchemy in the working directory.');
  }

  process.stdout.write(
    'PASS packaged binary --version, subcommand --help, secret-flag error, and clean-HOME auth error\n',
  );
}

/**
 * Opt-in real clean `npm install --ignore-scripts` verification in an empty `HOME` outside this
 * repository, ensuring a single deduplicated `effect` runtime and full stack evaluation.
 */
export function verifyCleanNpmInstall({ tarballPath, workDir, sourceVersion }) {
  const cleanRoot = join(workDir, 'clean-npm-install');
  const emptyHome = join(workDir, 'clean-npm-home');
  // The stack evaluation writes .alchemy to its own directory, which the binary must never do.
  const unrelatedCwd = join(workDir, 'clean-npm-unrelated-cwd');
  mkdirSync(cleanRoot, { recursive: true });
  mkdirSync(emptyHome, { recursive: true });
  mkdirSync(unrelatedCwd, { recursive: true });
  writeFileSync(
    join(cleanRoot, 'package.json'),
    `${JSON.stringify({ name: 'tarlane-clean-install-check', private: true, type: 'module' }, null, 2)}\n`,
  );
  runChecked({
    command: 'npm',
    args: ['install', '--ignore-scripts', '--no-audit', '--no-fund', tarballPath],
    cwd: cleanRoot,
    label: 'clean npm install',
    extraEnv: { HOME: emptyHome, npm_config_cache: join(emptyHome, '.npm-cache') },
  });

  runPackagedStackEval({
    pkgRoot: join(cleanRoot, 'node_modules/@tarlane/cli'),
    cwd: cleanRoot,
    label: 'clean npm install stack eval',
    extraEnv: { HOME: emptyHome },
  });
  verifyPackagedBinaryCli({
    binPath: join(cleanRoot, 'node_modules/.bin/tarlane'),
    unrelatedCwd,
    emptyHome,
    sourceVersion,
  });
  process.stdout.write('PASS real clean npm install (--ignore-scripts) verification\n');
}

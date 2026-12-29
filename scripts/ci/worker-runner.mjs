import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';

import { spawnGroup, stopGroup, throwIfInterrupted } from './local-workers.mjs';
import { repo } from './repo-files.mjs';

/**
 * How long a Worker may take to answer after `wrangler dev` starts, in milliseconds.
 */
const STARTUP_TIMEOUT_MS = 120_000;

/**
 * Pause between requests while a Worker is starting, in milliseconds.
 */
const POLL_INTERVAL_MS = 500;

/**
 * Time allowed for one request, in milliseconds. A Worker that accepts a connection and never
 * answers must not hang the check.
 */
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Time that trailing log lines get to reach the output before it is judged, in milliseconds.
 */
const TRAILING_LOG_WAIT_MS = 1000;

/**
 * Output that fails a check. A scheduled handler logs a failed job and still answers 200, so its
 * log lines are part of the list.
 */
const FORBIDDEN_OUTPUT = [
  /Disallowed operation called within global scope/iu,
  /Some functionality, such as asynchronous I\/O/iu,
  // Wrangler also puts this prefix before the warnings that a Worker logs, such as for a 401.
  /\[ERROR\] (?!\{.*"level":"WARN")/u,
  /Uncaught\b/u,
  /ReferenceError:/u,
  /SyntaxError:/u,
  /UnhandledPromiseRejection/u,
  /Cannot find module/iu,
  /scheduled task failed/iu,
  /maintenance step failed/iu,
];

/**
 * The wrangler that the repository pins, a devDependency of the Docker registry.
 */
const wranglerEntry = join(
  dirname(
    createRequire(join(repo, 'apps/docker-registry/package.json')).resolve('wrangler/package.json'),
  ),
  'bin/wrangler.js',
);

/**
 * Asks the OS for a free TCP port.
 */
function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

/**
 * Starts wrangler in the Worker's own directory. The returned state collects its output and records
 * why it ended.
 */
function startWrangler(worker, args) {
  const child = spawnGroup(
    process.execPath,
    [
      wranglerEntry,
      ...args,
      '--local',
      '--config',
      worker.configPath,
      '--persist-to',
      worker.state,
    ],
    { cwd: worker.dir, env: worker.env },
  );
  const run = { child, ended: undefined, output: '' };
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      // Wrangler colors its output even with NO_COLOR.
      run.output += stripVTControlCharacters(String(chunk));
    });
  }

  run.closed = new Promise((done, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      run.ended = code === 0 ? 'exit code 0' : `exit code ${code ?? signal}`;
      done(code);
    });
  });
  return run;
}

/**
 * Runs a wrangler command to completion and fails on a non-zero exit code.
 */
async function runWrangler(worker, args) {
  const run = startWrangler(worker, args);
  try {
    if ((await run.closed) !== 0) {
      throw new Error(`wrangler ${args.slice(0, 2).join(' ')}: ${run.ended}\n${run.output}`);
    }
  } finally {
    await stopGroup(run.child);
  }
}

/**
 * Writes the Worker's wrangler config into a new directory and applies its D1 migrations there.
 */
async function prepareWorker(key, { config }, workDir) {
  const dir = join(workDir, key);
  mkdirSync(join(dir, 'xdg'), { recursive: true });
  const worker = {
    dir,
    configPath: join(dir, 'wrangler.json'),
    state: join(dir, 'state'),
    env: {
      ...process.env,
      CI: '1',
      NO_COLOR: '1',
      WRANGLER_SEND_METRICS: 'false',
      WRANGLER_LOG_PATH: join(dir, 'logs'),
      XDG_CONFIG_HOME: join(dir, 'xdg'),
    },
  };
  writeFileSync(worker.configPath, `${JSON.stringify(config, null, 2)}\n`);
  await runWrangler(worker, ['d1', 'migrations', 'apply', config.name]);
  return worker;
}

/**
 * Requests a URL without following redirects.
 */
async function request(url) {
  const response = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return { status: response.status, headers: response.headers, body: await response.text() };
}

/**
 * Waits until the Worker answers any request. Fails when wrangler ends or the deadline passes.
 */
async function waitUntilReady(url, run, deadline = Date.now() + STARTUP_TIMEOUT_MS) {
  if (run.ended !== undefined) {
    throw new Error(`wrangler dev ended before the Worker answered (${run.ended})`);
  }

  if (Date.now() >= deadline) {
    throw new Error(`no answer within ${STARTUP_TIMEOUT_MS / 1000} s`);
  }

  try {
    await request(url);
  } catch {
    await delay(POLL_INTERVAL_MS);
    await waitUntilReady(url, run, deadline);
  }
}

/**
 * Sends one request and checks its status and, when the probe has one, its `accepts` condition.
 */
async function checkProbe(base, { path, status, accepts }) {
  const answer = await request(`${base}${path}`);
  if (answer.status !== status || (accepts !== undefined && !accepts(answer))) {
    throw new Error(
      `GET ${path} answered ${answer.status} with an unexpected status, header or body ` +
        `(expected ${status}): ${answer.body.slice(0, 200)}`,
    );
  }

  return `GET ${path} ${status}`;
}

/**
 * Runs every check against a started Worker and returns what was verified.
 */
async function exerciseWorker(target, base, run, session) {
  await waitUntilReady(`${base}${target.probes[0].path}`, run);
  const verified = await Promise.all(target.probes.map((probe) => checkProbe(base, probe)));
  if (target.scheduled) {
    verified.push(await checkProbe(base, { path: '/cdn-cgi/handler/scheduled', status: 200 }));
  }

  if (session !== undefined) {
    verified.push(await session.exercise(base));
  }

  await delay(TRAILING_LOG_WAIT_MS);
  return verified;
}

/**
 * Fails when a line of the Worker's output matches a forbidden pattern.
 */
function assertCleanOutput(output) {
  for (const line of output.split('\n')) {
    const pattern = FORBIDDEN_OUTPUT.find((candidate) => candidate.test(line));
    if (pattern !== undefined) {
      throw new Error(`output matched ${pattern}`);
    }
  }
}

/**
 * Boots one Worker with empty local D1 and R2 storage and checks it. The output is judged after the
 * server has stopped, so shutdown lines are included. `session` adds rows to the database first and
 * then drives the running Worker.
 */
async function checkWorker(key, target, workDir, session) {
  const worker = await prepareWorker(key, target, workDir);
  if (session !== undefined) {
    await runWrangler(worker, ['d1', 'execute', target.config.name, '--command', session.sql]);
  }

  const port = await freePort();
  const run = startWrangler(worker, [
    'dev',
    '--ip',
    '127.0.0.1',
    '--port',
    String(port),
    '--inspector-port',
    String(await freePort()),
    '--show-interactive-dev-session',
    'false',
    ...(target.scheduled ? ['--test-scheduled'] : []),
  ]);
  try {
    let verified;
    try {
      verified = await exerciseWorker(target, `http://127.0.0.1:${port}`, run, session);
    } finally {
      await stopGroup(run.child);
    }

    assertCleanOutput(run.output);
    return verified;
  } catch (error) {
    throw new Error(`${error.message}\n--- wrangler dev output ---\n${run.output}`, {
      cause: error,
    });
  }
}

/**
 * Checks Workers one after the other and prints a line for each. A failure does not stop the next
 * check. `keys` selects the Workers. Returns the labels of those that failed.
 */
export async function checkWorkers(targets, workDir, sessions = {}, keys = Object.keys(targets)) {
  if (keys.length === 0) {
    return [];
  }

  const [key, ...rest] = keys;
  const target = targets[key];
  const startedAt = Date.now();
  const failed = [];
  try {
    const verified = await checkWorker(key, target, workDir, sessions[key]);
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    process.stdout.write(`PASS ${target.label} (${seconds} s): ${verified.join(', ')}\n`);
  } catch (error) {
    await throwIfInterrupted();
    console.error(`FAIL ${target.label}: ${error.message}`);
    failed.push(target.label);
  }

  return [...failed, ...(await checkWorkers(targets, workDir, sessions, rest))];
}

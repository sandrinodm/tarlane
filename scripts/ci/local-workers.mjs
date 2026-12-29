import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay, setImmediate as nextLoopTurn } from 'node:timers/promises';

/**
 * Time a stopping wrangler gets to exit after SIGINT, in milliseconds.
 */
const STOP_GRACE_MS = 5000;

/**
 * Pause between SIGTERM and SIGKILL, in milliseconds.
 */
const SIGTERM_GRACE_MS = 200;

/**
 * Exit codes for the signals that end a check early: 128 plus the signal number.
 */
const SIGNAL_EXIT_CODES = new Map([
  ['SIGINT', 130],
  ['SIGTERM', 143],
]);

/**
 * Children whose process groups have not been stopped yet.
 */
const running = new Set();

/**
 * The first SIGINT or SIGTERM received, or undefined.
 */
let interruptedBy;

/**
 * Keeps an interrupted check from starting more work while its processes are being stopped.
 */
function assertNotInterrupted() {
  if (interruptedBy !== undefined) {
    throw new Error(`Interrupted by ${interruptedBy}`);
  }
}

/**
 * Starts a command in its own process group, so stopping it also stops the workerd that wrangler
 * starts. Its output is piped.
 */
export function spawnGroup(command, args, options) {
  assertNotInterrupted();
  const child = spawn(command, args, {
    ...options,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  running.add(child);
  return child;
}

/**
 * Signals a child's whole process group. Returns false when the group is gone.
 */
function signalGroup(child, signal) {
  if (child.pid === undefined) {
    return false;
  }

  try {
    return process.kill(-child.pid, signal);
  } catch {
    return false;
  }
}

/**
 * Stops a process group and waits until it is gone. SIGINT comes first because wrangler removes its
 * own temporary files when it can shut down normally.
 */
async function terminate(child) {
  const exited =
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise((done) => {
          child.once('exit', done);
        });
  if (signalGroup(child, 'SIGINT')) {
    await Promise.race([exited, delay(STOP_GRACE_MS, undefined, { ref: false })]);
    signalGroup(child, 'SIGTERM');
    await delay(SIGTERM_GRACE_MS);
    signalGroup(child, 'SIGKILL');
  }

  running.delete(child);
}

/**
 * Stops a child from `spawnGroup`. Fails after an interrupt, so the check does not move on to its
 * next step.
 */
export async function stopGroup(child) {
  await terminate(child);
  assertNotInterrupted();
}

/**
 * Lets a signal that arrived during a synchronous child process reach its listener, which happens
 * only when the event loop polls again. The first turn can end before that poll, the second
 * cannot.
 */
async function deliverPendingSignals() {
  await nextLoopTurn();
  await nextLoopTurn();
}

/**
 * Fails when the check was interrupted, also during the synchronous child process before this call.
 */
export async function throwIfInterrupted() {
  await deliverPendingSignals();
  assertNotInterrupted();
}

/**
 * Runs `work` with a new temporary directory. When it ends, fails, or is interrupted by SIGINT or
 * SIGTERM, stops the process groups that are still running and removes the directory. An interrupt
 * then exits with the code of its signal.
 */
export async function withWorkDir(prefix, work) {
  const interrupted = new Promise((resolveInterrupt) => {
    for (const signal of SIGNAL_EXIT_CODES.keys()) {
      // The listener stays installed: pnpm can pass on a signal that the terminal also sent, and the
      // second one must not cut the cleanup short.
      process.on(signal, () => {
        interruptedBy ??= signal;
        resolveInterrupt(undefined);
      });
    }
  });
  const workDir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await Promise.race([work(workDir), interrupted]);
  } finally {
    await deliverPendingSignals();
    await Promise.all(Array.from(running, terminate));
    rmSync(workDir, { force: true, recursive: true, maxRetries: 5 });
    if (interruptedBy !== undefined) {
      process.exit(SIGNAL_EXIT_CODES.get(interruptedBy));
    }
  }
}

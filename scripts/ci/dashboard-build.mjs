import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

/**
 * Builds the dashboard Worker into `apps/web/dist`. The build changes the working directory and the
 * environment of its process, so it runs in one of its own.
 */
export function buildDashboardWorker() {
  const result = spawnSync(process.execPath, [join(import.meta.dirname, 'build-web-worker.mjs')], {
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    throw new Error(`Dashboard Worker build failed with exit code ${result.status ?? 1}`);
  }
}

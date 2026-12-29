import { existsSync } from 'node:fs';

import { buildDashboardWorker } from './dashboard-build.mjs';
import { withWorkDir } from './local-workers.mjs';
import { checkWorkers } from './worker-runner.mjs';
import { sourceTargets } from './worker-targets.mjs';

/**
 * Command-line options: `--browser` adds the Chromium checks, and `--no-build` reuses the dashboard
 * build in `apps/web/dist`. pnpm passes on the `--` that may come before them.
 */
const knownFlags = new Set(['--', '--browser', '--no-build']);

/**
 * Options given on the command line.
 */
const flags = new Set(process.argv.slice(2).filter((arg) => knownFlags.has(arg)));

/**
 * Workers named on the command line, or all of them.
 */
const requested = process.argv.slice(2).filter((arg) => !knownFlags.has(arg));

/**
 * Names of the Workers to check.
 */
const keys = requested.length === 0 ? Object.keys(sourceTargets) : requested;

/**
 * Names that match no Worker.
 */
const unknown = keys.filter((key) => !Object.hasOwn(sourceTargets, key));
if (unknown.length > 0) {
  console.error(
    `Unknown target ${unknown.join(', ')}; use ${Object.keys(sourceTargets).join(', ')}`,
  );
  process.exit(2);
}

if (keys.includes('web')) {
  if (!flags.has('--no-build')) {
    buildDashboardWorker();
  } else if (!existsSync(sourceTargets.web.config.main)) {
    console.error('The dashboard has no build yet; run again without --no-build.');
    process.exit(2);
  }
}

/**
 * Extra steps for the dashboard: a seeded admin session that Chromium drives. Playwright is loaded
 * only when it is needed.
 */
const sessions = {};
if (flags.has('--browser')) {
  const { checkDashboardInteractions } = await import('./dashboard-browser.mjs');
  const { dashboardFixture } = await import('./dashboard-session.mjs');
  await checkDashboardInteractions();
  sessions.web = await dashboardFixture(sourceTargets.web.config.vars.SESSION_SECRET);
}

/**
 * Labels of the Workers that failed.
 */
const failed = await withWorkDir('tarlane-worker-check-', (workDir) =>
  checkWorkers(sourceTargets, workDir, sessions, keys),
);
process.exit(failed.length === 0 ? 0 : 1);

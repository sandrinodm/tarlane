import { cronTask } from '@tarlane/workers';
import { Effect } from 'effect';

import type { Env } from './env.ts';

import { createApp } from './app.ts';
import { dockerRuntime } from './runtime/layer.ts';
import { runDockerCleanup } from './storage/cleanup/index.ts';

/**
 * Docker registry app shared by every request in this isolate.
 */
const app = createApp();

/**
 * Worker module: the `fetch` handler for HTTP requests and the `scheduled` handler for cron runs.
 */
export default {
  /**
   * Cloudflare Worker fetch entrypoint.
   */
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    return app.fetch(request, env, ctx);
  },

  /**
   * Cron entrypoint for upload, session, and garbage cleanup.
   *
   * Each task runs even when an earlier one fails; failures are logged instead of rejecting the
   * scheduled event.
   */
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await dockerRuntime(env).runPromise(
      Effect.all([cronTask('docker.cron.cleanup_failed', runDockerCleanup())], {
        concurrency: 1,
        discard: true,
      }),
    );
  },
};

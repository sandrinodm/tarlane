import { cronTask } from '@tarlane/workers';
import { Effect } from 'effect';

import type { Env } from './env.ts';

import { logOutsideRuntime, makeWebHandler } from './api/web-handler.ts';
import { runNpmCleanup } from './packages/cleanup/index.ts';
import { dispatchHookDeliveries } from './packages/hooks/index.ts';
import { registryRuntime } from './runtime/layer.ts';

/**
 * Fetch handler shared by every request in this isolate.
 *
 * The router and the `HttpApi` handlers are built once, here, as the Workers guide asks; they hold
 * no bindings. Per-request state (the env runtime's services, the request, background work) travels
 * in the context argument.
 */
const handler = makeWebHandler();

/**
 * The Worker's entrypoints: `fetch` for HTTP requests and `scheduled` for cron triggers.
 */
export default {
  /**
   * Cloudflare Worker fetch entrypoint.
   *
   * The entrypoint delegates request handling to the `HttpApi` edge so route matching, the auth
   * gate, OpenAPI metadata and the shared error envelopes all remain in application modules instead
   * of Worker bootstrap code.
   */
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handler(request, env, ctx);
  },

  /**
   * Cron entrypoint for OIDC nonce and abandoned publish cleanup.
   *
   * Each task runs even when an earlier one fails; failures are logged instead of rejecting the
   * scheduled event.
   */
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    try {
      await registryRuntime(env).runPromise(
        Effect.all(
          [
            cronTask('npm.cron.cleanup_failed', runNpmCleanup()),
            // Deliver hooks for changes made outside registry requests, such as
            // dashboard edits; request-time dispatch covers registry writes.
            cronTask('npm.cron.hook_dispatch_failed', dispatchHookDeliveries()),
          ],
          { concurrency: 1, discard: true },
        ),
      );
    } catch (error) {
      // Only a runtime that cannot be built gets here.
      await logOutsideRuntime('scheduled run failed', error, { event: 'npm.cron.failed' });
    }
  },
};

import type { Env } from '../env.ts';

import { makeWebHandler } from '../api/web-handler.ts';

/**
 * The shared handler, built on first use so importing this module costs nothing.
 */
let handler: ReturnType<typeof makeWebHandler> | undefined;

/**
 * Sends a request through the HttpApi edge, as `fetch` does in `index.ts`. `ctx` is optional so
 * specs can call it without a Worker execution context; hooks are only dispatched after writes when
 * one is given.
 *
 * The router is stateless, so one handler serves every env a spec builds.
 */
export function fetchApi(env: Env, request: Request, ctx?: ExecutionContext): Promise<Response> {
  handler ??= makeWebHandler();
  return handler(request, env, ctx);
}

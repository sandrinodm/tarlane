import { workerLogger } from '@tarlane/logger';
import { BackgroundWork } from '@tarlane/workers';
import { withoutBodyForHead } from '@tarlane/workers/http-server';
import { Cause, Context, Effect, Layer } from 'effect';
import { HttpRouter, HttpServer } from 'effect/http';
import { HttpApiBuilder } from 'effect/http-api';

import type { Env } from '../env.ts';

import { internalErrorResponse } from '../http/errors.ts';
import { AccountsHandlers } from '../routes/accounts/http.ts';
import { AttestationsHandlers } from '../routes/attestations/http.ts';
import { AuditHandlers } from '../routes/audit/http.ts';
import { ChangesHandlers } from '../routes/changes/http.ts';
import { DocsRoutes } from '../routes/docs/http.ts';
import { DownloadsHandlers } from '../routes/downloads/http.ts';
import { FilesHandlers } from '../routes/files/http.ts';
import { HealthHandlers } from '../routes/health/http.ts';
import { HooksHandlers } from '../routes/hooks/http.ts';
import { KeysHandlers } from '../routes/keys/http.ts';
import { OidcHandlers } from '../routes/oidc/http.ts';
import { PackagesHandlers } from '../routes/packages/http.ts';
import { SearchHandlers } from '../routes/search/http.ts';
import { StageHandlers } from '../routes/stage/http.ts';
import { TrustHandlers } from '../routes/trust/http.ts';
import { WhoamiHandlers } from '../routes/whoami/http.ts';
import { registryRuntime } from '../runtime/layer.ts';
import { RegistryApi } from './api.ts';
import { HasExecutionContext, RegistryEdge } from './middleware.ts';
import { safeRequestLogFields } from './redact.ts';
import { RegistryAuthLive } from './security.ts';

/**
 * Handler layers of every group.
 */
const Handlers = Layer.mergeAll(
  HealthHandlers,
  WhoamiHandlers,
  KeysHandlers,
  SearchHandlers,
  AuditHandlers,
  AccountsHandlers,
  AttestationsHandlers,
  DownloadsHandlers,
  ChangesHandlers,
  HooksHandlers,
  OidcHandlers,
  TrustHandlers,
  StageHandlers,
  FilesHandlers,
  PackagesHandlers,
);

/**
 * Every route of the API plus the edge middleware, ready for the router.
 */
const RegistryRoutes = Layer.mergeAll(
  HttpApiBuilder.layer(RegistryApi).pipe(Layer.provide(Handlers), Layer.provide(RegistryAuthLive)),
  DocsRoutes,
).pipe(Layer.provide(RegistryEdge), Layer.provide(HttpServer.layerServices));

/**
 * Logger layer for failures outside the env runtime, independent of it so a runtime that cannot be
 * built still gets its 500 response and its log line.
 */
const outsideRuntimeLoggerLayer = workerLogger('@tarlane/npm-registry');

/**
 * Router settings that make the edge match paths the way the registry always has: paths are
 * case-sensitive, a trailing or doubled slash is a different path, and no parameter is cut short
 * (package names and tarball names can be long, and an encoded scoped name is longer still).
 */
const routerConfig = {
  /**
   * Package and route names are case-sensitive.
   */
  caseSensitive: true,

  /**
   * `/pkg/` is not `/pkg`.
   */
  ignoreTrailingSlash: false,

  /**
   * `//pkg` is not `/pkg`.
   */
  ignoreDuplicateSlashes: false,

  /**
   * Longer than any package, tarball or file name a URL can carry.
   */
  maxParamLength: 8192,
};

/**
 * Builds the fetch handler for the registry API.
 *
 * The router and its handlers are built once, here, as the Workers guide asks; they hold no Worker
 * bindings. Each request brings its own services in the context argument: the env runtime's
 * registry services and background work from the execution context.
 */
export function makeWebHandler(): (
  request: Request,
  env: Env,
  ctx: ExecutionContext | undefined,
) => Promise<Response> {
  const web = HttpRouter.toWebHandler(RegistryRoutes, { disableLogger: true, routerConfig });

  return async (request, env, ctx) => {
    try {
      const services = await registryRuntime(env).context();
      return await web.handler(
        request,
        Context.mergeAll(
          services,
          Context.make(
            BackgroundWork,
            BackgroundWork.fromExecutionContext(ctx, (error) =>
              logBackgroundFailure(services, request, error),
            ),
          ),
          Context.make(HasExecutionContext, ctx !== undefined),
        ),
      );
    } catch (error) {
      return failedOutsideRuntime(request, error);
    }
  };
}

/**
 * Answers a request whose env runtime could not be built (or whose handler rejected) with the
 * generic 500 envelope, and logs why through a standalone logger. Nothing about the failure reaches
 * the client.
 */
async function failedOutsideRuntime(request: Request, error: unknown): Promise<Response> {
  await logOutsideRuntime('registry request failed', error, {
    event: 'registry.request.failed',
    ...safeRequestLogFields(request),
  });
  return withoutBodyForHead(request, internalErrorResponse());
}

/**
 * Logs a failure of a Worker entrypoint through the standalone logger.
 */
export function logOutsideRuntime(
  message: string,
  error: unknown,
  annotations: Partial<ReturnType<typeof safeRequestLogFields>> & { event: string },
): Promise<void> {
  return Effect.runPromise(
    Effect.logError(message, Cause.die(error)).pipe(
      Effect.annotateLogs(annotations),
      Effect.provide(outsideRuntimeLoggerLayer),
    ),
  );
}

/**
 * Logs a rejected background promise as a warning with the request's context.
 *
 * Runs synchronously inside the promise's rejection handler, so the line is written before the
 * Worker may stop waiting for the background work.
 */
function logBackgroundFailure(
  services: Context.Context<never>,
  request: Request,
  error: unknown,
): void {
  Effect.runSyncWith(services)(
    Effect.logWarning('background work failed', Cause.fail(error)).pipe(
      Effect.annotateLogs({ event: 'background.work.failed', ...safeRequestLogFields(request) }),
    ),
  );
}

import type { HttpServerRequest } from 'effect/http';

import { workerLogger } from '@tarlane/logger';
import { BackgroundWork, requestLogFields, requestPath } from '@tarlane/workers';
import { withoutBodyForHead } from '@tarlane/workers/http-server';
import { Cause, Context, Effect } from 'effect';
import { HttpEffect } from 'effect/http';

import type { Env } from './env.ts';
import type { DockerRoute } from './runtime/http.ts';
import type { DockerServices } from './runtime/layer.ts';

import { dockerError } from './http/errors.ts';
import { authRoute } from './routes/auth/index.ts';
import { baseRoute } from './routes/base/index.ts';
import { blobRoute } from './routes/blobs/index.ts';
import { catalogRoute } from './routes/catalog/index.ts';
import { manifestRoute } from './routes/manifests/index.ts';
import { referrerRoute } from './routes/referrers/index.ts';
import { tagRoute } from './routes/tags/index.ts';
import { unmatchedResponse } from './routes/unmatched.ts';
import { uploadRoute } from './routes/uploads/index.ts';
import { dockerHttpApp, findRoute, underV2 } from './runtime/http.ts';
import { dockerRuntime } from './runtime/layer.ts';

/**
 * Optional dependencies used to configure the Docker registry app.
 */
type CreateAppOptions = {
  /**
   * Effect logger layer used by app-level error handling.
   */
  loggerLayer?: LoggerLayer;

  /**
   * Extra route matchers, tried after the built-in ones.
   */
  routes?: ReadonlyArray<DockerRoute>;
};

/**
 * The Docker registry app: a Worker `fetch` handler plus a test helper.
 */
export type DockerApp = {
  /**
   * Handles one request. `env` and `ctx` are optional so unit tests can call the app without Worker
   * bindings.
   */
  fetch: (request: Request, env?: PartialEnvBindings, ctx?: ExecutionContext) => Promise<Response>;

  /**
   * Test helper that builds `http://localhost<path>` (or takes an absolute URL or a `Request`) and
   * calls `fetch`.
   */
  request: (
    input: string | Request,
    init?: RequestInit,
    env?: PartialEnvBindings,
    ctx?: ExecutionContext,
  ) => Promise<Response>;
};

/**
 * Inputs for serving one request with a Worker env.
 */
type ServeWithEnvInput = {
  /**
   * Effect web handler shared by all requests to this app.
   */
  handler: DockerHandler;

  /**
   * Worker bindings for this request.
   */
  env: PartialEnvBindings;

  /**
   * Incoming HTTP request.
   */
  request: Request;

  /**
   * Execution context for background work, when running inside a Worker.
   */
  ctx: ExecutionContext | undefined;

  /**
   * Standalone logger layer used when required bindings are missing.
   */
  loggerLayer: LoggerLayer;
};

/**
 * Worker env viewed with nullable/optional bindings so runtime checks can catch misconfigured
 * deployments.
 */
type PartialEnvBindings = { readonly [K in keyof Env]?: Env[K] | null | undefined };

/**
 * Services the app effect needs from the Worker env runtime and from each request.
 */
type AppServices = DockerServices | HttpServerRequest.HttpServerRequest | BackgroundWork;

/**
 * Effect supplies the HTTP request. The Worker supplies bindings and background work.
 */
type DockerHandler = (
  request: Request,
  context: Context.Context<DockerServices | BackgroundWork>,
) => Promise<Response>;

/**
 * Logger layer for app-level error handling when no logger is injected, built once per isolate
 * instead of per app.
 */
const defaultLoggerLayer = workerLogger('@tarlane/docker-registry');

/**
 * The logger layer the app runs its failure handling with.
 */
type LoggerLayer = typeof defaultLoggerLayer;

/**
 * Matches an absolute `http://` or `https://` URL passed to `app.request`.
 */
const ABSOLUTE_URL_PATTERN = /^https?:\/\//;

/**
 * Built-in route table, in the order the routes are tried: the token service, then the route groups
 * under `/v2/`, then the catalog and version check.
 */
const dockerRoutes: ReadonlyArray<DockerRoute> = [
  authRoute,
  underV2(uploadRoute),
  underV2(blobRoute),
  underV2(manifestRoute),
  underV2(tagRoute),
  catalogRoute,
  underV2(referrerRoute),
  baseRoute,
];

/**
 * Creates the Docker registry app for the Worker.
 *
 * `effect/http` turns the app effect into a fetch handler; the app routes on the raw pathname
 * itself (see `dockerHttpApp`). Handlers run as Effects through the env runtime and handle their
 * own failures.
 */
export function createApp(options: CreateAppOptions = {}): DockerApp {
  const routes = [...dockerRoutes, ...(options.routes ?? [])];
  const loggerLayer = options.loggerLayer ?? defaultLoggerLayer;
  const handler = HttpEffect.toWebHandlerWith<never, AppServices>(Context.empty())(
    Effect.interruptible(dockerHttpApp(routes)),
  );

  /**
   * Serves one request: static answers without an env, the gated app effect with one.
   */
  const serve = async (
    request: Request,
    env: PartialEnvBindings | undefined,
    ctx: ExecutionContext | undefined,
  ) => {
    if (env === undefined) {
      return serveWithoutEnv(routes, request, loggerLayer);
    }

    return serveWithEnv({ handler, env, request, ctx, loggerLayer });
  };

  /**
   * Worker `fetch` entry point; any failure that escapes becomes `outsideFailure`.
   */
  const fetch = (
    request: Request,
    env?: PartialEnvBindings,
    ctx?: ExecutionContext,
  ): Promise<Response> =>
    serve(request, env, ctx).catch((error: unknown) => outsideFailure(error, request, loggerLayer));
  return {
    fetch,
    request: (input, init, env, ctx) => fetch(toRequest(input, init), env, ctx),
  };
}

/**
 * Answers a request that arrived without a Worker env: the version endpoint and unmatched paths
 * need no service, so they are answered here, and any route that needs services fails.
 */
async function serveWithoutEnv(
  routes: Array<DockerRoute>,
  request: Request,
  loggerLayer: LoggerLayer,
): Promise<Response> {
  // Only Worker-less unit tests call the app without an env (the Workers
  // runtime always passes one). The version endpoint and unmatched paths
  // need no service, so they are answered here; anything else fails.
  const method = request.method;
  const path = requestPath(request);
  const claimed = findRoute(routes, method, path);
  if (claimed === undefined) {
    return withoutBodyForHead(request, unmatchedResponse(path));
  }

  const version = claimed === baseRoute ? baseRoute(method, path) : null;
  if (version !== null) {
    return withoutBodyForHead(request, await Effect.runPromise(version));
  }

  // Reached by a route that needs services, which no runtime can provide.
  return outsideFailure(
    new TypeError('the Docker registry needs Worker bindings to handle this request'),
    request,
    loggerLayer,
  );
}

/**
 * Returns the names of required Worker bindings that are absent at runtime.
 */
function missingRequiredBindings(env: PartialEnvBindings): Array<string> {
  return REQUIRED_BINDINGS.filter((name) => env[name] === undefined || env[name] === null);
}

/**
 * Narrows a Worker env once all required bindings have been verified present.
 */
function hasRequiredBindings(env: PartialEnvBindings): env is Env {
  return env.DB !== undefined && env.DB !== null && env.BUCKET !== undefined && env.BUCKET !== null;
}

/**
 * Serves a request with the Worker env: the gated app effect runs in the env runtime, unless a
 * binding the registry needs is missing.
 */
async function serveWithEnv({
  handler,
  env,
  request,
  ctx,
  loggerLayer,
}: ServeWithEnvInput): Promise<Response> {
  // A deployed Worker with a missing binding fails closed: the auth gate and
  // every handler need D1, and the handlers need R2.
  if (!hasRequiredBindings(env)) {
    return missingBindings(missingRequiredBindings(env), request, loggerLayer);
  }

  const context = await dockerRuntime(env).context();
  return handler(
    request,
    Context.add(
      context,
      BackgroundWork,
      BackgroundWork.fromExecutionContext(ctx, (error) =>
        logBackgroundFailure(context, request, error),
      ),
    ),
  );
}

/**
 * Answers a failure outside the app effect (a matcher that throws, a missing runtime). Bindings may
 * be absent, so this logs through a standalone logger instead of the env runtime.
 */
function outsideFailure(
  error: unknown,
  request: Request,
  loggerLayer: LoggerLayer,
): Promise<Response> {
  return Effect.runPromise(
    Effect.logError('docker registry request failed', Cause.die(error)).pipe(
      Effect.annotateLogs({
        event: 'docker.registry.request.failed',
        ...requestLogFields(request),
      }),
      Effect.as(withoutBodyForHead(request, internalErrorResponse())),
      Effect.provide(loggerLayer),
    ),
  );
}

/**
 * Answers a Worker whose env lacks a binding the registry needs: every request gets the generic
 * 500, so authentication is never skipped, and the missing bindings are logged (names only) so the
 * deployment can be fixed.
 */
function missingBindings(
  missing: ReadonlyArray<string>,
  request: Request,
  loggerLayer: LoggerLayer,
): Promise<Response> {
  return Effect.runPromise(
    Effect.logError('docker registry is missing required Worker bindings').pipe(
      Effect.annotateLogs({
        event: 'docker.registry.config.binding_missing',
        missingBindings: missing,
        ...requestLogFields(request),
      }),
      Effect.as(withoutBodyForHead(request, internalErrorResponse())),
      Effect.provide(loggerLayer),
    ),
  );
}

/**
 * The generic 500 for a failure the registry cannot describe to the client.
 */
function internalErrorResponse(): Response {
  return dockerError(500, 'UNKNOWN', 'internal registry error');
}

/**
 * Worker bindings without which no request can be served safely.
 */
const REQUIRED_BINDINGS = ['DB', 'BUCKET'] as const satisfies ReadonlyArray<keyof Env>;

/**
 * Logs a rejected background promise as a warning with the request's context.
 *
 * Runs synchronously inside the promise's rejection handler, so the line is written before the
 * Worker may stop waiting for the background work.
 */
function logBackgroundFailure(
  context: Context.Context<DockerServices>,
  request: Request,
  error: unknown,
): void {
  Effect.runSyncWith(context)(
    Effect.logWarning('background work failed', Cause.fail(error)).pipe(
      Effect.annotateLogs({ event: 'background.work.failed', ...requestLogFields(request) }),
    ),
  );
}

/**
 * Builds the request for `app.request`: a path or absolute URL becomes a request against
 * `http://localhost`, and a `Request` passes through.
 */
function toRequest(input: string | Request, init: RequestInit | undefined): Request {
  if (typeof input !== 'string') {
    return init === undefined ? input : new Request(input, init);
  }

  if (ABSOLUTE_URL_PATTERN.test(input)) {
    return new Request(input, init);
  }

  const path = input.startsWith('/') ? input : `/${input}`;
  return new Request(`http://localhost${path}`, init);
}

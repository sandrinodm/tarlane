import { requestLogFields, requestPath } from '@tarlane/workers';
import { propagateInterrupt, serverResponse } from '@tarlane/workers/http-server';
import { Cause, Effect, Schema } from 'effect';

import type { RouteServices } from './layer.ts';

import { dockerAuthGate } from '../auth/challenge.ts';
import { makeRequestAuth, RequestAuth } from '../auth/request-auth.ts';
import { dockerError } from '../http/errors.ts';
import { unmatchedResponse } from '../routes/unmatched.ts';
import { DockerRegistryError } from './errors.ts';
import { webRequest } from './request.ts';

/**
 * Decides whether a route group owns a request.
 *
 * It sees the method and the raw, percent-encoded pathname, runs synchronously and must not throw
 * for a well-formed request. It returns the handler effect when the group owns the request and null
 * otherwise. A handler may still resolve to null to decline after matching, and the next group is
 * tried.
 */
export type DockerRoute = (
  method: string,
  path: string,
) => Effect.Effect<Response | null, Error, RouteServices> | null;

/**
 * Limits a route group to paths under `/v2/`.
 *
 * Route matchers split paths loosely (empty segments are dropped), so without this guard `//v2/...`
 * would reach a group the auth gate never covered.
 */
export function underV2(route: DockerRoute): DockerRoute {
  return (method, path) => (path.startsWith('/v2/') ? route(method, path) : null);
}

/**
 * Finds the first route that owns a request, or undefined when none does.
 *
 * Matching is synchronous and creates the handler effect without running it.
 */
export function findRoute(
  routes: ReadonlyArray<DockerRoute>,
  method: string,
  path: string,
): DockerRoute | undefined {
  return routes.find((route) => route(method, path) !== null);
}

/**
 * Runs the auth gate, then the first route that owns the request, then the unmatched-route mapping,
 * and renders every outcome as a Docker response.
 */
const dispatch = Effect.fnUntraced(function* (
  routes: ReadonlyArray<DockerRoute>,
  method: string,
  path: string,
) {
  if (path.startsWith('/v2/')) {
    yield* dockerAuthGate;
  }

  for (const route of routes) {
    const handler = route(method, path);
    if (handler === null) {
      continue;
    }

    const response = yield* handler;
    if (response !== null) {
      return response;
    }
  }

  return unmatchedResponse(path);
});

/**
 * The whole Docker registry HTTP app as one effect.
 *
 * Docker paths embed multi-segment repository names, and the auth gate and the handlers must agree
 * on which route a request reaches, so routing works on the raw, percent-encoded pathname: nothing
 * here decodes or normalizes it. `routes` are tried in order after the gate; the first handler that
 * returns a response wins. There is no way to skip the gate: a Worker that lacks a binding is
 * answered by `createApp` before this runs.
 *
 * `DockerRegistryError` failures become Docker error envelopes. Interruptions propagate. Any other
 * failure is logged with request context and answered with a generic `UNKNOWN` 500. `RequestAuth`
 * is created once per request here, so the gate and the handler share one bearer lookup.
 *
 * Effect owns the status and headers while Workers stream the body directly.
 *
 * It is `Effect.fnUntraced` on purpose: a request is one span, named below, not one span for the
 * app and another inside it.
 */
export const dockerHttpApp = Effect.fnUntraced(function* (routes: ReadonlyArray<DockerRoute>) {
  const request = yield* webRequest;
  const path = requestPath(request);
  const response = yield* dispatch(routes, request.method, path).pipe(
    Effect.provideServiceEffect(RequestAuth, makeRequestAuth(request)),
    Effect.catchIf(Schema.is(DockerRegistryError), (error) => Effect.succeed(error.toResponse())),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? propagateInterrupt(cause)
        : Effect.logError('docker registry request failed', cause).pipe(
            Effect.annotateLogs({ event: 'docker.registry.request.failed' }),
            Effect.as(dockerError(500, 'UNKNOWN', 'internal registry error')),
          ),
    ),
    Effect.annotateLogs(requestLogFields(request)),
    Effect.withSpan(`${request.method} docker.registry`),
  );
  return serverResponse(response);
});

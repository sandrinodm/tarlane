import type { HttpServerResponse } from 'effect/http';

import { IncomingRequest } from '@tarlane/workers';
import { propagateInterrupt, serverResponse } from '@tarlane/workers/http-server';
import { Cause, Context, Effect } from 'effect';
import { HttpRouter, HttpServerError, HttpServerRequest } from 'effect/http';
import { HttpApiError } from 'effect/http-api';

import { makeRequestAuth, RequestAuth } from '../auth/tokens.ts';
import { errorResponse, internalErrorResponse, notFoundResponse } from '../http/errors.ts';
import {
  dispatchHooksAfterWrite,
  isOidcExchangePath,
  isWriteMethod,
  registryAuthGate,
} from './gate.ts';
import { routingTarget } from './path.ts';
import { routeTemplate, safeRequestLogFields } from './redact.ts';
import { failureResponse } from './respond.ts';

/**
 * Whether the request came with a Worker execution context.
 *
 * Hooks are only dispatched after writes when there is one (unit tests call the app without a
 * context). The edge sets it per request.
 */
export class HasExecutionContext extends Context.Reference<boolean>(
  '@tarlane/npm-registry/HasExecutionContext',
  {
    defaultValue: () => false,
  },
) {}

/**
 * The first status code that marks a failed response. Hooks are dispatched only for writes answered
 * with a lower status.
 */
const FIRST_ERROR_STATUS = 400;

/**
 * The 400 an invalid request part gets, in the registry error envelope.
 */
function schemaErrorResponse(): Response {
  return errorResponse(400, 'bad_request', 'invalid request', 'E_BAD_REQUEST');
}

/**
 * Whether a response answers a write request without an error status.
 */
function isSuccessfulWrite(
  request: Request,
  response: HttpServerResponse.HttpServerResponse,
): boolean {
  return isWriteMethod(request.method) && response.status < FIRST_ERROR_STATUS;
}

/**
 * Turns anything that escapes the router into a registry response.
 *
 * - An unmatched route is the npm 404 envelope.
 * - A request part the framework could not decode is a 400 in the same shape. The endpoints decode
 *   only plain strings, so this is a safety net, and a response-side encoding failure (`Body`,
 *   `ResponseHeaders`) is a server fault, not the client's.
 * - Any other framework failure or defect is logged and answered with the generic 500. Framework
 *   failures are logged by reason only: they carry the request, whose headers include the bearer
 *   token.
 */
export const edgeFailure = (
  cause: Cause.Cause<unknown>,
): Effect.Effect<HttpServerResponse.HttpServerResponse> => {
  if (Cause.hasInterruptsOnly(cause)) {
    return propagateInterrupt(cause);
  }

  const failure = Cause.findErrorOption(cause);
  const error = failure._tag === 'Some' ? failure.value : undefined;
  if (HttpServerError.isHttpServerError(error)) {
    if (error.reason._tag === 'RouteNotFound') {
      return Effect.succeed(serverResponse(notFoundResponse()));
    }

    return Effect.logError('registry request failed').pipe(
      Effect.annotateLogs({ event: 'registry.request.failed', reason: error.reason._tag }),
      Effect.as(serverResponse(internalErrorResponse())),
    );
  }

  const defect = Cause.findDefect(cause);
  const thrown = defect._tag === 'Success' ? defect.success : undefined;
  if (HttpApiError.HttpApiSchemaError.is(thrown)) {
    return Effect.logWarning('registry request part rejected by the api schema').pipe(
      Effect.annotateLogs({ event: 'registry.api.schema_error', kind: thrown.kind }),
      Effect.as(
        serverResponse(
          thrown.kind === 'Body' || thrown.kind === 'ResponseHeaders'
            ? internalErrorResponse()
            : schemaErrorResponse(),
        ),
      ),
    );
  }

  return failureResponse(cause).pipe(Effect.map(serverResponse));
};

/**
 * The registry edge: one global middleware around the whole router.
 *
 * For each request it
 *
 * 1. Creates `RequestAuth` once, so the auth gate and the handler share one token lookup;
 * 2. Routes on the path the registry has always matched (scoped names joined, escapes decoded the way
 *    the registry always has);
 * 3. Runs the registry-wide auth gate before routing, so unknown paths are gated too, and only the two
 *    OIDC exchange routes are exempt;
 * 4. Maps unmatched routes and escaped failures to npm envelopes;
 * 5. Delivers hooks after a successful write when an execution context exists.
 *
 * Capture the original Worker request before rewriting the router URL so the body and the original
 * query remain available to handlers.
 */
export const RegistryEdge = HttpRouter.middleware<{
  provides: RequestAuth | IncomingRequest;
  handles: HttpServerError.HttpServerError;
}>()(
  (httpEffect) =>
    Effect.gen(function* () {
      const serverRequest = yield* HttpServerRequest.HttpServerRequest;
      const request = yield* HttpServerRequest.toWeb(serverRequest).pipe(Effect.orDie);
      const target = routingTarget(request.url);
      const auth = yield* makeRequestAuth(request);
      return yield* Effect.gen(function* () {
        const denied = isOidcExchangePath(target.path)
          ? null
          : yield* registryAuthGate(request).pipe(
              Effect.map((gateResponse) =>
                gateResponse === null ? null : serverResponse(gateResponse),
              ),
              Effect.catchCause(edgeFailure),
            );
        // The router would match an empty segment to a parameter; the registry never has.
        const response =
          denied ??
          (target.hasEmptySegment
            ? serverResponse(notFoundResponse())
            : yield* httpEffect.pipe(
                Effect.provideService(
                  HttpServerRequest.HttpServerRequest,
                  serverRequest.modify({ url: target.routerUrl }),
                ),
                Effect.catchIf(HttpServerError.isHttpServerError, (error) =>
                  edgeFailure(Cause.fail(error)),
                ),
                Effect.catchDefect((defect) => edgeFailure(Cause.die(defect))),
              ));
        if ((yield* HasExecutionContext) && isSuccessfulWrite(request, response)) {
          yield* dispatchHooksAfterWrite;
        }

        return response;
      }).pipe(
        Effect.provideService(IncomingRequest, request),
        Effect.provideService(RequestAuth, auth),
        Effect.annotateLogs(safeRequestLogFields(request)),
        Effect.withSpan(`${request.method} ${routeTemplate(target.path)}`),
      );
    }).pipe(Effect.interruptible),
  { global: true },
);

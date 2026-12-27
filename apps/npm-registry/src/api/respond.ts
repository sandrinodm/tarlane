import type { HttpServerResponse } from 'effect/http';

import { IncomingRequest } from '@tarlane/workers';
import { propagateInterrupt, serverResponse } from '@tarlane/workers/http-server';
import { Cause, Effect, Schema } from 'effect';

import { internalErrorResponse } from '../http/errors.ts';
import { RegistryError } from '../runtime/errors.ts';

/**
 * Logs an unexpected failure and builds the generic 500 envelope.
 *
 * Storage and database details never reach the client. The line carries the request fields that the
 * edge annotates for the whole request.
 */
export const failureResponse = Effect.fnUntraced(function* (cause: Cause.Cause<unknown>) {
  yield* Effect.logError('registry request failed', cause).pipe(
    Effect.annotateLogs({ event: 'registry.request.failed' }),
  );
  return internalErrorResponse();
});

/**
 * Adapts a route effect that produces a web `Response` to an HttpApi handler result.
 *
 * `RegistryError` failures become npm error envelopes whatever their status, so an endpoint's
 * declared error list is documentation and never decides what the client sees. Any other failure or
 * defect is logged and answered with a generic 500. An interrupt-only cause stays an interrupt.
 *
 * Middleware sees the same status and headers as the client, including for streamed responses.
 */
export const respond = <E, R>(
  effect: Effect.Effect<Response, E, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, R> =>
  effect.pipe(
    Effect.catchIf(
      (error): error is E & RegistryError => Schema.is(RegistryError)(error),
      (error) => Effect.succeed(error.toResponse()),
    ),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? propagateInterrupt(cause) : failureResponse(cause),
    ),
    Effect.map(serverResponse),
  );

/**
 * First value of a query parameter of the original request (the registry has only ever read the
 * first of a repeated key).
 */
export const queryParam = (
  name: string,
): Effect.Effect<string | undefined, never, IncomingRequest> =>
  IncomingRequest.use((request) =>
    Effect.succeed(new URL(request.url).searchParams.get(name) ?? undefined),
  );

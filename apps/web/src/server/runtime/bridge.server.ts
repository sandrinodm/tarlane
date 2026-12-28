import type { SchemaAST } from 'effect';

import { requestLogFields } from '@tarlane/workers';
import { Effect, Exit, Schema } from 'effect';

import type { WebServices } from './layer.server.ts';
import type { HandlerError } from './thrown.server.ts';

import { WebError } from './errors.server.ts';
import { webRuntime } from './layer.server.ts';
import { CurrentRequest } from './request.server.ts';
import {
  genericFailureMessage,
  logUnexpectedFailure,
  newFailureReference,
  thrownFor,
  toThrown,
} from './thrown.server.ts';

export { toThrown, type HandlerError } from './thrown.server.ts';

/**
 * Decodes untrusted operation input with a Schema. A failure becomes a client-facing `WebError`
 * whose message is the Schema issue text, custom check messages included.
 *
 * Unknown keys are stripped by default. Pass `{ onExcessProperty: 'error' }` to reject them.
 */
export const decodeInput =
  <S extends Schema.Decoder<unknown>>(schema: S, options?: SchemaAST.ParseOptions) =>
  (input: unknown): Effect.Effect<S['Type'], WebError> =>
    Schema.decodeUnknownEffect(
      schema,
      options,
    )(input).pipe(
      Effect.mapError((error) => new WebError({ reason: 'invalid_input', message: error.message })),
    );

/**
 * Resolve a dashboard operation or throw its mapped HTTP error or redirect. Only call this within a
 * Worker request. Cookies and response headers are resolved through that context each time an
 * effect touches them, so the context survives async boundaries.
 */
export async function runDashboard<A>(
  effect: Effect.Effect<A, HandlerError, WebServices>,
): Promise<A> {
  const exit = await webRuntime().runPromiseExit(
    withRequestLogFields(effect).pipe(Effect.withSpan('dashboard.request')),
  );
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }

  // The reference and the log line need the runtime. If it is gone, the failure
  // still reaches the browser, generically.
  throw await webRuntime()
    .runPromise(withRequestLogFields(thrownFor(exit.cause)))
    .catch(() => toThrown(exit.cause));
}

/**
 * Runs an effect for an API route and returns its Response.
 *
 * Expected failures must already be mapped to a Response by the effect; a defect is logged with a
 * reference and answered with a plain-text 500 that carries only the generic message and that
 * reference. The route's own request is served as `CurrentRequest`, so the route does not rely on
 * the async context.
 */
export async function routeHandler(
  request: Request,
  effect: Effect.Effect<Response, never, WebServices>,
): Promise<Response> {
  const exit = await webRuntime().runPromiseExit(
    effect.pipe(Effect.provide(CurrentRequest.layerFor(request)), Effect.withSpan('routeHandler')),
  );
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }

  const reference = await webRuntime()
    .runPromise(
      Effect.gen(function* () {
        const id = yield* newFailureReference;
        yield* logUnexpectedFailure(exit.cause, id, 'route.failed');

        return id;
      }).pipe(Effect.provide(CurrentRequest.layerFor(request)), withRequestLogFields),
    )
    .catch(() => 'unavailable');
  return new Response(genericFailureMessage(reference), {
    status: 500,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/**
 * Annotates the logs of an effect with the request's method, path, address and user agent, when a
 * request is available.
 */
const withRequestLogFields = <A, E>(
  effect: Effect.Effect<A, E, WebServices>,
): Effect.Effect<A, E, WebServices> =>
  CurrentRequest.use((current) => current.request).pipe(
    Effect.map(requestLogFields),
    Effect.catchCause(() => Effect.undefined),
    Effect.flatMap((fields) =>
      fields === undefined ? effect : Effect.annotateLogs(effect, fields),
    ),
  );

import { Cause, Effect } from 'effect';
import { HttpServerResponse } from 'effect/http';

/**
 * Expose a registry response's status and headers to Effect middleware. Only the body stays raw so
 * Workers can forward a native R2 stream without buffering or re-encoding it, and Effect can cancel
 * the stream when suppressing a HEAD body.
 */
export function serverResponse(response: Response): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.fromWeb(response, { raw: true });
}

/**
 * Apply the same HEAD semantics to fallback responses produced before Effect starts.
 */
export function withoutBodyForHead(request: Request, response: Response): Response {
  return request.method === 'HEAD'
    ? HttpServerResponse.toWeb(serverResponse(response), { withoutBody: true })
    : response;
}

/**
 * Propagate an interrupt-only failure with its original client-disconnect annotation. Effect uses
 * that annotation to distinguish a client abort from server shutdown.
 */
export function propagateInterrupt(cause: Cause.Cause<unknown>): Effect.Effect<never> {
  return Effect.failCause(Cause.fromReasons<never>(cause.reasons.filter(Cause.isInterruptReason)));
}

import { Effect } from 'effect';
import { HttpServerRequest } from 'effect/http';

/**
 * The Web `Request` of the HTTP request being handled.
 *
 * The edge builds `HttpServerRequest` from the Worker's `Request`, so this returns that same
 * object: headers, the unread body stream and the raw percent-encoded URL stay exactly as the
 * client sent them. A request that did not come from a Web `Request` cannot reach this app, so a
 * conversion failure is a defect.
 */
export const webRequest: Effect.Effect<Request, never, HttpServerRequest.HttpServerRequest> =
  HttpServerRequest.HttpServerRequest.use((request) => HttpServerRequest.toWeb(request)).pipe(
    Effect.orDie,
  );

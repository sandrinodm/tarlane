import { jsonResponse } from './responses.ts';

/**
 * Shared JSON error response body.
 *
 * The same envelope is used across registry routes so clients can handle failures consistently.
 */
interface ErrorResponse {
  /**
   * Human-readable explanation.
   *
   * Npm prints this field after the status line (`403 Forbidden - PUT ... - <error>`), so it
   * carries the message rather than a code. Handlers should avoid secrets, raw tokens, and stack
   * traces here.
   */
  error: string;

  /**
   * Same explanation as `error`, kept for clients that read `reason`.
   */
  reason: string;

  /**
   * Machine-readable error family, such as `forbidden` or `publish_invalid`.
   *
   * This stays stable for client-side branching and observability grouping.
   */
  type: string;

  /**
   * HTTP status code mirrored into the body.
   *
   * Duplicating the status helps npm tooling and logs that primarily show JSON body content.
   */
  statusCode: number;

  /**
   * Optional precise registry error code.
   *
   * This gives clients and tests a stable value for specific failure causes without overloading the
   * broad `type` field.
   */
  code?: string;
}

/**
 * Builds a registry error body without allocating a Response.
 *
 * This is useful when a route needs to inspect, log, or wrap a standard error envelope before
 * returning it to the client.
 */
function errorBody(statusCode: number, type: string, reason: string, code?: string): ErrorResponse {
  const body = { error: reason, reason, type, statusCode };
  return code === undefined ? body : { ...body, code };
}

/**
 * Creates a JSON Response using the shared registry error envelope.
 *
 * All route-level error helpers should flow through this method so status codes, body shape, and
 * JSON headers stay aligned.
 */
export function errorResponse(
  statusCode: number,
  type: string,
  reason: string,
  code?: string,
): Response {
  return jsonResponse(errorBody(statusCode, type, reason, code), {
    status: statusCode,
  });
}

/**
 * Creates the default JSON 404 response for unmatched routes.
 *
 * Returning the shared envelope keeps unmatched routes consistent with route-level failures instead
 * of falling back to a plain-text response.
 */
export function notFoundResponse(reason = 'route not found'): Response {
  return errorResponse(404, 'not_found', reason, 'E_ROUTE_NOT_FOUND');
}

/**
 * Creates the default JSON 500 response for uncaught route errors.
 *
 * The response deliberately hides implementation details; the app-level error handler logs the real
 * error server-side before returning this envelope.
 */
export function internalErrorResponse(reason = 'unexpected server error'): Response {
  return errorResponse(500, 'internal_error', reason, 'E_INTERNAL');
}

import { Schema } from 'effect';

/**
 * Marker carried by every error whose message may be shown to the user.
 *
 * The request boundary rethrows a client-facing failure as a plain `Error` with this message; any
 * other failure is treated as unexpected.
 */
export interface ClientFacing {
  /**
   * Always `true`; distinguishes client-facing errors from internal ones.
   */
  readonly clientFacing: true;

  /**
   * Text shown to the dashboard user, byte for byte.
   */
  readonly message: string;
}

/**
 * Expected failure of a dashboard action.
 *
 * `message` reaches the browser verbatim, exactly as the `Error.message` of the exception it
 * replaces did.
 */
export class WebError
  extends Schema.TaggedError<WebError>()('WebError', {
    /**
     * Machine-readable category for logs and tests.
     */
    reason: Schema.Literals([
      'invalid_input',
      'forbidden',
      'admin_required',
      'not_found',
      'conflict',
      'limit',
      'failed',
    ]),

    /**
     * Text shown to the user.
     */
    message: Schema.String,
  })
  implements ClientFacing
{
  /**
   * Marks the message as safe to show in the dashboard.
   */
  readonly clientFacing = true as const;
}

/**
 * Client-facing validation error without embedding any form values.
 */
export function invalid(message: string) {
  return new WebError({ reason: 'invalid_input', message });
}

/**
 * Ends the request with a router redirect. Login is the only target today.
 */
export class Redirect extends Schema.TaggedError<Redirect>()('Redirect', {
  /**
   * Route the browser is sent to.
   */
  to: Schema.Literals(['/login']),
}) {
  /**
   * Destination used by the dashboard request bridge.
   */
  get options() {
    return { to: this.to };
  }
}

/**
 * Ends the request with the router's not-found result.
 */
export class NotFound extends Schema.TaggedError<NotFound>()('NotFound', {}) {}

/**
 * Whether a value is an error that may be shown to the user.
 */
export function isClientFacing(value: unknown): value is ClientFacing {
  return (
    typeof value === 'object' &&
    value !== null &&
    'clientFacing' in value &&
    value.clientFacing === true &&
    'message' in value &&
    typeof value.message === 'string'
  );
}

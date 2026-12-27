import { Cause, Context, Effect } from 'effect';

/**
 * Message logged for a background effect that failed, shared by the Effect and the fallback
 * reporter.
 */
const BACKGROUND_FAILURE_MESSAGE = 'background work failed';

/**
 * Event name on the log line for a failed background effect, so the line can be filtered by it.
 */
const BACKGROUND_FAILURE_EVENT = 'background.work.failed';

/**
 * The HTTP request currently being handled by a Worker route.
 *
 * Route effects read headers, the client address, and the path through this service instead of
 * threading the raw `Request` through every call.
 */
export class IncomingRequest extends Context.Service<IncomingRequest, Request>()(
  '@tarlane/workers/IncomingRequest',
) {}

/**
 * Returns the request pathname without query parameters, which may carry secrets.
 */
export function requestPath(request: Request): string {
  return new URL(request.url).pathname;
}

/**
 * Reads the request user-agent for audit rows and structured logs.
 */
export function userAgent(request: Request): string | null {
  return request.headers.get('User-Agent');
}

/**
 * Reads the client IP address from the trusted `CF-Connecting-IP` edge header.
 *
 * Returns `null` when the header is absent or blank rather than falling back to client-controlled
 * `X-Forwarded-For` values.
 */
export function clientIpAddress(request: Request): string | null {
  const cloudflareIp = request.headers.get('CF-Connecting-IP')?.trim();
  return cloudflareIp !== undefined && cloudflareIp !== '' ? cloudflareIp : null;
}

/**
 * Structured request fields attached to request-scoped log lines.
 */
export type RequestLogFields = {
  /**
   * Client IP address derived from edge headers, or null when unavailable.
   */
  readonly ipAddress: string | null;

  /**
   * HTTP request method.
   */
  readonly method: string;

  /**
   * Request pathname without query parameters.
   */
  readonly path: string;

  /**
   * Request User-Agent header value, or null when absent.
   */
  readonly userAgent: string | null;
};

/**
 * Structured request fields attached to request-scoped log lines.
 */
export function requestLogFields(request: Request): RequestLogFields {
  return {
    ipAddress: clientIpAddress(request),
    method: request.method,
    path: requestPath(request),
    userAgent: userAgent(request),
  };
}

/**
 * Work that may outlive the response, such as cache fills.
 *
 * Workers cancel pending promises once a response finishes unless they are registered with
 * `ExecutionContext.waitUntil`; routes provide this service from the request's execution context.
 */
export class BackgroundWork extends Context.Service<
  BackgroundWork,
  {
    /**
     * Keeps the promise running after the response has been returned.
     */
    readonly waitUntil: (promise: Promise<unknown>) => void;
  }
>()('@tarlane/workers/BackgroundWork') {
  /**
   * Builds the service from an optional execution context; without one the promise simply runs
   * unattended, which is what tests and local tools need.
   *
   * A rejected promise never becomes an unhandled rejection: it is passed to `onError`, which
   * callers point at their logger.
   */
  static fromExecutionContext(
    context: Pick<ExecutionContext, 'waitUntil'> | undefined,
    onError: (error: unknown) => void = reportBackgroundFailure,
  ) {
    return BackgroundWork.of({
      waitUntil: (promise) => {
        const guarded = promise.catch((error: unknown) => {
          try {
            onError(error);
          } catch {
            // Reporting must never turn into a new rejection.
          }
        });
        context?.waitUntil(guarded);
      },
    });
  }
}

/**
 * Runs an effect after the response with the caller's services, so work such as read auditing does
 * not add latency. Failures and defects never reach the response; they are logged as warnings
 * through the caller's logger.
 */
export const runInBackground = Effect.fnUntraced(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
) {
  const background = yield* BackgroundWork;
  const fiber = yield* Effect.forkDetach(effect.pipe(Effect.catchCause(logBackgroundFailure)));
  background.waitUntil(
    new Promise<void>((resolve) => {
      fiber.addObserver(() => {
        resolve();
      });
    }),
  );
});

/**
 * Logs a failed background effect as a warning. An interrupt is not a failure, so it is dropped.
 */
function logBackgroundFailure<E>(cause: Cause.Cause<E>): Effect.Effect<void> {
  if (Cause.hasInterruptsOnly(cause)) {
    return Effect.void;
  }

  return Effect.logWarning(BACKGROUND_FAILURE_MESSAGE, cause).pipe(
    Effect.annotateLogs({ event: BACKGROUND_FAILURE_EVENT }),
  );
}

/**
 * Without an installed logger there is no redaction layer. Report only the fixed event and message,
 * keeping the rejected value out of the platform console.
 */
function reportBackgroundFailure(): void {
  console.warn(
    JSON.stringify({
      level: 'WARN',
      message: BACKGROUND_FAILURE_MESSAGE,
      annotations: { event: BACKGROUND_FAILURE_EVENT },
    }),
  );
}

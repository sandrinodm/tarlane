import { DatabaseError } from '@tarlane/db/d1';
import { StorageError } from '@tarlane/storage';
import { Cause, Effect, Option, Predicate, Schema } from 'effect';

import type { ClientFacing } from './errors.server.ts';

import { containsQueryError, sanitizeErrorCause } from '../auth/error-cause.server.ts';
import { prefixedId } from '../ids.server.ts';
import { isClientFacing, NotFound, Redirect } from './errors.server.ts';

/**
 * Errors a dashboard workflow may fail with.
 */
export type HandlerError = ClientFacing | Redirect | NotFound;

/**
 * Value thrown at the framework edge for a failed handler effect.
 */
export type ThrownValue = Error | Redirect | NotFound;

/**
 * Runtime type guard for {@link Redirect}.
 */
const isRedirectError = Schema.is(Redirect);

/**
 * Runtime type guard for {@link NotFound}.
 */
const isNotFoundError = Schema.is(NotFound);

/**
 * Runtime type guard for {@link DatabaseError}.
 */
const isDatabaseError = Schema.is(DatabaseError);

/**
 * Runtime type guard for {@link StorageError}.
 */
const isStorageError = Schema.is(StorageError);

/**
 * Reference shown when none could be generated.
 */
const UNAVAILABLE_REFERENCE = 'unavailable';

/**
 * The text the browser receives for a failure that is not client-facing. The reference ties it to
 * the server log line that carries the details.
 */
export const genericFailureMessage = (reference: string): string =>
  `Something went wrong. Reference: ${reference}`;

/**
 * Maps a failure cause to the value thrown at the framework.
 *
 * Expected failures keep their client-visible shape: a client-facing error becomes a plain `Error`
 * with the same message, `Redirect` and `NotFound` become the router's own results.
 *
 * Unexpected failures (defects, and failures that are not client-facing) never expose their own
 * message, which can quote SQL, parameters or configuration names: they become a generic `Error`
 * that carries `reference`. Use {@link thrownFor} at the edge to also generate the reference and log
 * the details.
 */
export function toThrown(
  cause: Cause.Cause<unknown>,
  reference: string = UNAVAILABLE_REFERENCE,
): ThrownValue {
  const failure = Cause.findErrorOption(cause);
  if (Option.isSome(failure)) {
    const error = failure.value;
    if (isRedirectError(error)) {
      return error;
    }

    if (isNotFoundError(error)) {
      return error;
    }

    if (isClientFacing(error)) {
      return Object.defineProperty(new Error(error.message), 'clientFacing', { value: true });
    }
  }

  return Object.assign(new Error(genericFailureMessage(reference)), {
    clientFacing: true,
    internal: true,
  });
}

/**
 * Whether a cause is a failure the browser must not see the details of.
 */
export function isUnexpected(cause: Cause.Cause<unknown>): boolean {
  const failure = Cause.findErrorOption(cause);
  return !(
    Option.isSome(failure) &&
    (isRedirectError(failure.value) ||
      isNotFoundError(failure.value) ||
      isClientFacing(failure.value))
  );
}

/**
 * Characters after the `ref_` prefix in a failure reference.
 */
const FAILURE_REFERENCE_LENGTH = 10;

/**
 * Creates a short reference for one unexpected failure.
 */
export const newFailureReference = prefixedId('ref', FAILURE_REFERENCE_LENGTH).pipe(
  Effect.catchCause(() => Effect.succeed(UNAVAILABLE_REFERENCE)),
);

/**
 * Deepest `cause` level logged below the failure itself, as in `serializeError`.
 */
const MAX_LOGGED_CAUSE_DEPTH = 3;

/**
 * One level of the cause chain of a logged failure.
 */
type LoggedCause = {
  /**
   * Tag or error class name.
   */
  name: string;

  /**
   * Library error code, or null.
   */
  code: string | null;

  /**
   * Sanitized message, or null below a failed database or storage call, whose driver messages can
   * quote the SQL and its parameters.
   */
  message: string | null;
};

/**
 * Whether a value is a failed database or storage call.
 */
function isInfrastructureError(error: unknown): error is DatabaseError | StorageError {
  return isDatabaseError(error) || isStorageError(error);
}

/**
 * The tag of a tagged error, or its class name.
 */
function errorTagOf(error: unknown, fallback: string): string {
  return Predicate.isObject(error) && '_tag' in error && typeof error._tag === 'string'
    ? error._tag
    : fallback;
}

/**
 * A line of a stack trace that describes a call frame, as opposed to the message.
 */
const STACK_FRAME_PATTERN = /^\s+at /;

/**
 * The stack of an error with its message lines replaced by `headline`, or null when it has none.
 * Only the `at ...` frames are kept, so nothing of the original message (which can span lines) is
 * logged.
 */
function sanitizedStack(error: unknown, headline: string): string | null {
  if (!Predicate.isError(error) || typeof error.stack !== 'string') {
    return null;
  }

  const frames = error.stack.split('\n').filter((line) => STACK_FRAME_PATTERN.test(line));
  return [headline, ...frames].join('\n');
}

/**
 * Describes the `cause` chain below an error, at most `MAX_LOGGED_CAUSE_DEPTH` levels, each level
 * sanitized. From a failed database or storage call or a query error down, only names and codes are
 * kept.
 */
function describeCauseChain(error: unknown): Array<LoggedCause> {
  const chain: Array<LoggedCause> = [];
  let opaque = isInfrastructureError(error) || containsQueryError(error);
  let current = Predicate.isError(error) ? error.cause : undefined;
  for (
    let depth = 0;
    depth < MAX_LOGGED_CAUSE_DEPTH && current !== undefined && current !== null;
    depth += 1
  ) {
    opaque ||= isInfrastructureError(current) || containsQueryError(current);
    const described = sanitizeErrorCause(current);
    chain.push({
      name: errorTagOf(current, described.name),
      code: described.code,
      message: opaque ? null : described.message,
    });
    current = Predicate.isError(current) ? current.cause : undefined;
  }

  return chain;
}

/**
 * Log fields describing a failure without secrets: the error's tag, name, code, a sanitized
 * message, its stack frames and a sanitized cause chain. A failed database or storage call gets
 * `<tag> failed` as its message, the operation, and the driver's name and code, never the query or
 * its parameters.
 */
export function failureLogFields(defect: unknown) {
  const infrastructure = isInfrastructureError(defect) ? defect : undefined;
  const original = infrastructure === undefined ? defect : infrastructure.cause;
  const described = sanitizeErrorCause(original);
  const tag = errorTagOf(defect, described.name);
  // A driver message can quote the SQL and its parameters, so a failed database
  // or storage call logs none.
  const message =
    infrastructure === undefined ? described.message : `${infrastructure._tag} failed`;
  return {
    errorTag: tag,
    errorName: described.name,
    errorCode: described.code,
    errorMessage: message,
    errorStack: sanitizedStack(defect, `${tag}: ${message}`),
    errorCauses: describeCauseChain(defect),
    operation: infrastructure?.operation ?? null,
  };
}

/**
 * Logs an unexpected failure with its reference and {@link failureLogFields}.
 */
export const logUnexpectedFailure = Effect.fn('runtime.logUnexpectedFailure')(function* (
  cause: Cause.Cause<unknown>,
  reference: string,
  event: 'server_fn.failed' | 'route.failed',
) {
  yield* Effect.logError('request failed unexpectedly').pipe(
    Effect.annotateLogs({ event, reference, ...failureLogFields(Cause.squash(cause)) }),
  );
});

/**
 * Maps a failure cause to the value thrown at the framework. An unexpected failure gets a fresh
 * reference and is logged under it.
 */
export const thrownFor = Effect.fn('runtime.thrownFor')(function* (cause: Cause.Cause<unknown>) {
  if (!isUnexpected(cause)) {
    return toThrown(cause);
  }

  const reference = yield* newFailureReference;
  yield* logUnexpectedFailure(cause, reference, 'server_fn.failed');

  return toThrown(cause, reference);
});

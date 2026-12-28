import { Predicate } from 'effect';
import { isSqlError } from 'effect/sql/SqlError';

/**
 * Minimal, claim-free description of an error from an identity provider exchange; safe to attach as
 * an error cause and to log.
 */
export type SanitizedErrorCause = {
  /**
   * Error class name.
   */
  name: string;

  /**
   * Library error code, or null when the error has none.
   */
  code: string | null;

  /**
   * Short error message without token or claim values.
   */
  message: string;
};

/**
 * Longest message copied into a sanitized cause.
 */
const MAX_MESSAGE_LENGTH = 200;

/**
 * Message used for database query errors, whose own messages quote the SQL parameters (emails,
 * identifiers).
 */
const queryErrorMessage = 'database query failed';

/**
 * Longest `cause` chain inspected for database query errors.
 */
const MAX_CAUSE_DEPTH = 5;

/**
 * Returns whether an error is an Effect SQL error or carries the executed `query` and `params`.
 */
function isQueryError(error: Error): boolean {
  return isSqlError(error) || ('query' in error && 'params' in error);
}

/**
 * Reads a string `code` property from an error, or null.
 */
function errorCode(error: unknown): string | null {
  if (!Predicate.isObject(error) || !('code' in error)) {
    return null;
  }

  return typeof error.code === 'string' ? error.code : null;
}

/**
 * Finds a database query error in an error or its `cause` chain.
 */
function findQueryError(error: Error): Error | null {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth += 1) {
    if (isQueryError(current)) {
      return current;
    }

    current = current.cause;
  }

  return null;
}

/**
 * Whether an error is, or wraps within a few `cause` levels, a database query error whose message
 * and fields quote the SQL and its parameters.
 */
export function containsQueryError(error: unknown): boolean {
  return error instanceof Error && findQueryError(error) !== null;
}

/**
 * Reduces an error to its name, code and a short message. Database query errors keep only their
 * name and code (taken from the wrapped driver error when needed), because their messages include
 * the query parameters.
 *
 * Errors from oauth4webapi carry claims, token response bodies and JWTs in their own `cause` and
 * `body` properties, so the original error must never be attached to a logged error.
 */
export function sanitizeErrorCause(error: unknown): SanitizedErrorCause {
  if (!(error instanceof Error)) {
    return { name: typeof error, code: null, message: 'non-error value thrown' };
  }

  const queryError = findQueryError(error);
  if (queryError !== null) {
    return {
      name: queryError.name,
      code: errorCode(queryError) ?? errorCode(queryError.cause),
      message: queryErrorMessage,
    };
  }

  const code = errorCode(error);
  return {
    name: error.name,
    code,
    // Parser errors can quote a fragment of the body they failed to parse.
    message:
      error instanceof SyntaxError ? 'invalid JSON' : error.message.slice(0, MAX_MESSAGE_LENGTH),
  };
}

import { Predicate } from 'effect';

/**
 * Safe pattern for runtime error names and codes retained when sanitizing a `fetch` rejection.
 */
const SAFE_ERROR_TOKEN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Reads a short, token-shaped error code from an error object, returning undefined otherwise.
 */
function readErrorCode(value: unknown): string | undefined {
  if (!Predicate.isObject(value) || !Predicate.hasProperty(value, 'code')) {
    return undefined;
  }

  return typeof value.code === 'string' && SAFE_ERROR_TOKEN.test(value.code)
    ? value.code
    : undefined;
}

/**
 * Replaces a raw `fetch` rejection with a fresh `Error` carrying only its safe error name, optional
 * error code, and target origin.
 *
 * Runtime `fetch` errors can embed the requested URL (including secret webhook paths or query
 * parameters) in their message, stack, or nested `cause`; dropping the raw error keeps those out of
 * logs while preserving the failure category.
 */
export function sanitizeFetchCause(cause: unknown, origin: string): Error {
  const rawName =
    Predicate.isObject(cause) &&
    Predicate.hasProperty(cause, 'name') &&
    typeof cause.name === 'string'
      ? cause.name
      : undefined;
  const name = rawName !== undefined && SAFE_ERROR_TOKEN.test(rawName) ? rawName : 'FetchError';
  const nestedCause =
    Predicate.isObject(cause) && Predicate.hasProperty(cause, 'cause') ? cause.cause : undefined;
  const code = readErrorCode(cause) ?? readErrorCode(nestedCause);
  const summary =
    code !== undefined
      ? `${name} (${code}) while fetching ${origin}`
      : `${name} while fetching ${origin}`;
  const sanitized = new Error(summary);
  sanitized.name = name;
  return sanitized;
}

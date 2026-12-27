import { Cause, Predicate, Redacted, Schema } from 'effect';

/**
 * Reason categories for actionable operator CLI failures.
 */
export const OperatorErrorReason = Schema.Literals([
  'validation_failed',
  'invalid_target',
  'secret_in_argv',
  'secret_missing',
  'release_integrity_failed',
  'auth_failed',
  'account_mismatch',
  'state_not_found',
  'state_incomplete',
  'state_unsupported_manifest',
  'state_unknown_release',
  'state_error',
  'safety_blocked',
  'upgrade_blocked',
  'downgrade_blocked',
  'rollback_blocked',
  'cloudflare_api_failed',
  'probe_failed',
  'backup_failed',
  'cancelled',
]);

/**
 * Union of typed operator CLI failure reasons.
 */
export type OperatorErrorReason = typeof OperatorErrorReason.Type;

/**
 * Actionable, redacted operator CLI failure.
 *
 * Every user-facing failure across commands, policy checks and service adapters is mapped into
 * `CliOperatorError` with an explicit reason, human-readable message and optional next-step
 * guidance. Secret values must never appear in `message` or `guidance`.
 */
export class CliOperatorError extends Schema.TaggedError<CliOperatorError>()('CliOperatorError', {
  /**
   * Machine-readable classification of the failure.
   */
  reason: OperatorErrorReason,

  /**
   * Concise description of what failed.
   */
  message: Schema.String,

  /**
   * Optional operator recovery or remediation steps.
   */
  guidance: Schema.optional(Schema.String),

  /**
   * Optional process exit code hint (defaults to 1).
   */
  exitCode: Schema.optional(Schema.Number),
}) {}

/**
 * Structural type guard for `CliOperatorError` values safe across package boundaries.
 */
export function isCliOperatorError(value: unknown): value is CliOperatorError {
  return Predicate.isTagged(value, 'CliOperatorError');
}

/**
 * Replaces any occurrence of supplied secret values in `text` with `[REDACTED]`.
 */
export function redactSecrets(text: string, secrets: Iterable<Redacted.Redacted | string>): string {
  let sanitized = text;
  for (const entry of secrets) {
    const raw = Redacted.isRedacted(entry) ? Redacted.value(entry) : entry;
    if (raw.length > 0 && sanitized.includes(raw)) {
      sanitized = sanitized.replaceAll(raw, '[REDACTED]');
    }
  }

  return sanitized;
}

/**
 * Patterns matching bearer tokens, API keys, or authorization headers that must never be echoed in
 * sanitized error summaries.
 */
const SENSITIVE_ERROR_PATTERNS: ReadonlyArray<RegExp> = [
  /Bearer\s+[^\s,'";]+/giu,
  /X-Auth-Key[:=]\s*[^\s,'";]+/giu,
  /(?:token|secret|password|api[_-]?key)\s*[:=]\s*[^\s,'";]+/giu,
];

/**
 * Strips potentially sensitive credential fragments from a single-line error summary.
 */
function sanitizeLine(raw: string, fallback: string): string {
  const firstLine = raw.split('\n')[0]?.trim() ?? '';
  if (firstLine.length === 0) {
    return fallback;
  }

  let sanitized = firstLine;
  for (const pattern of SENSITIVE_ERROR_PATTERNS) {
    sanitized = sanitized.replaceAll(pattern, '[REDACTED]');
  }

  return sanitized.slice(0, 240);
}

/**
 * Extracts a concise, non-sensitive summary message from an unknown thrown value or Error.
 */
export function safeErrorMessage(error: unknown, fallback: string): string {
  if (isCliOperatorError(error)) {
    return error.message;
  }

  if (Predicate.isError(error) && error.message.trim().length > 0) {
    return sanitizeLine(error.message, fallback);
  }

  if (
    Predicate.isObject(error) &&
    Predicate.hasProperty(error, 'message') &&
    typeof error.message === 'string' &&
    error.message.trim().length > 0
  ) {
    return sanitizeLine(error.message, fallback);
  }

  if (typeof error === 'string' && error.trim().length > 0) {
    return sanitizeLine(error, fallback);
  }

  return fallback;
}

/**
 * Sanitized summary extracted from an Effect `Cause`.
 */
export interface InspectedErrorCause {
  /**
   * Typed operator error when the cause originated from `CliOperatorError`.
   */
  readonly operator: CliOperatorError | undefined;

  /**
   * Concise, credential-scrubbed single-line message.
   */
  readonly message: string;
}

/**
 * Extracts either a typed `CliOperatorError` or a sanitized non-sensitive error message from an
 * Effect `Cause` (handling both typed failures and defects such as `CredentialsUnavailable`).
 */
export function inspectErrorCause(
  cause: Cause.Cause<unknown>,
  fallback: string,
): InspectedErrorCause {
  const squashed = Cause.squash(cause);
  if (isCliOperatorError(squashed)) {
    return { operator: squashed, message: squashed.message };
  }

  return { operator: undefined, message: safeErrorMessage(squashed, fallback) };
}

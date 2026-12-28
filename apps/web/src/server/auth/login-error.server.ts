import { Schema } from 'effect';

/**
 * Sanitized description of an identity provider failure: only the error name, a library code and a
 * short message, never claims, tokens or response bodies.
 */
export const SanitizedErrorCauseSchema = Schema.Struct({
  /**
   * Error class name.
   */
  name: Schema.String,

  /**
   * Library error code, or null when the error has none.
   */
  code: Schema.NullOr(Schema.String),

  /**
   * Short error message without token or claim values.
   */
  message: Schema.String,
});

/**
 * A login step failed for a reason that is logged and audited but never shown to the user, who only
 * sees the generic callback failure.
 *
 * `code` is the machine-readable text the Promise code used as the error message
 * (`github_callback_failed`, `google_invalid_id_token`, `okta_callback_failed`, `issuer_mismatch`,
 * ...), and `message` returns it, so logs and specs that read the message see the same value.
 * `cause` is always the sanitized description of the underlying error, never the error.
 */
export class LoginError extends Schema.TaggedError<LoginError>()('LoginError', {
  /**
   * Login provider the failure belongs to (`google`, `github`, `okta`, `auth0`).
   */
  provider: Schema.String,

  /**
   * Machine-readable failure code.
   */
  code: Schema.String,

  /**
   * Sanitized description of the underlying error, when there is one.
   */
  cause: Schema.optional(SanitizedErrorCauseSchema),
}) {
  /**
   * The failure code, so logs and callers that read `message` see the code itself.
   */
  override get message(): string {
    return this.code;
  }
}

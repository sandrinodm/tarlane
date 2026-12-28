import { requestPath } from '@tarlane/workers';
import { Effect, Schema } from 'effect';

import type { CreateSessionInput } from '../services/sessions.service.ts';

import { CurrentRequest } from '../runtime/request.server.ts';
import { Sessions } from '../services/sessions.service.ts';

/**
 * Failure raised by a provider verifier to reject a sign in with a specific, audited failure reason
 * instead of the generic callback failure.
 */
export class LoginRejected extends Schema.TaggedError<LoginRejected>()('LoginRejected', {
  /**
   * Machine-readable reason recorded in logs and audit events and shown to the user as the
   * `/login?error=` value.
   */
  reason: Schema.Literals(['email_not_verified', 'connection_not_allowed']),
}) {
  /**
   * The reason, so logs and callers that read `message` see the reason itself.
   */
  override get message(): string {
    return this.reason;
  }
}

/**
 * Explains why a verified login got no session. The answer only refines the message, so a failure
 * to read it is logged and answered with `session_rejected`: the caller still warns and audits.
 */
export const explainSessionRejection = Effect.fnUntraced(function* (input: CreateSessionInput) {
  const sessions = yield* Sessions;
  const request = yield* (yield* CurrentRequest).request;
  return yield* sessions.explainRejection(input).pipe(
    Effect.catchDefect((defect) =>
      Effect.logError('login rejection could not be explained', defect).pipe(
        Effect.annotateLogs({
          event: 'auth.login.explanation_failed',
          path: requestPath(request),
          provider: input.loginProvider,
        }),
        Effect.as('session_rejected' as const),
      ),
    ),
  );
});

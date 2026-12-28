import { requestPath } from '@tarlane/workers';
import { Effect } from 'effect';

import { CurrentRequest } from '../runtime/request.server.ts';
import { failureLogFields } from '../runtime/thrown.server.ts';
import { AuditLogs } from '../services/audit-logs.service.ts';
import { peekSessionUser, Sessions } from '../services/sessions.service.ts';
import { nowSeconds } from '../utils.server.ts';
import { Session } from './session.server.ts';

/**
 * Revokes the current dashboard session and clears the browser cookie.
 *
 * The session is revoked by its token first, then the cookie is cleared, so a failed revocation
 * answers 500 with the cookie intact and the user can retry. The audit user is read without
 * extending the session and is best effort: a failed lookup or audit write never prevents the
 * revocation. The answer is always a 302 to `/login`.
 */
export const logout = Effect.fn('auth.logout')(function* () {
  const session = yield* Session;
  const sessions = yield* Sessions;
  const { sessionId } = yield* session.data;
  const headers = new Headers({ Location: '/login' });
  if (sessionId === undefined) {
    yield* session.clear;

    return new Response(null, { status: 302, headers });
  }

  const now = yield* nowSeconds;
  // A failed lookup is a defect; interruption still propagates. Only sanitized fields are
  // logged, never the query.
  const user = yield* peekSessionUser(sessionId, now).pipe(
    Effect.catchDefect((defect) =>
      Effect.logError('logout audit lookup failed').pipe(
        Effect.annotateLogs({
          event: 'auth.logout.audit_lookup_failed',
          ...failureLogFields(defect),
        }),
        Effect.as(null),
      ),
    ),
  );
  yield* sessions.revoke(sessionId);
  yield* session.clear;

  if (user !== null) {
    yield* safeAuditLogout(user, now);
  }

  return new Response(null, { status: 302, headers });
});

/**
 * Writes a best-effort dashboard logout audit event. A failure is logged and swallowed.
 */
const safeAuditLogout = Effect.fnUntraced(function* (
  user: { userId: string; email: string },
  now: number,
) {
  const current = yield* CurrentRequest;
  const request = yield* current.request;
  const audit = yield* AuditLogs;
  yield* audit
    .writeAuth({
      eventType: 'auth.logout',
      actorUserId: user.userId,
      actorLabel: user.email,
      targetUserId: user.userId,
      ipAddress: yield* current.ipAddress,
      userAgent: yield* current.userAgent,
      now,
    })
    .pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logError('auth audit log failed', cause).pipe(
          Effect.annotateLogs({
            event: 'auth.audit_log.failed',
            auditEventType: 'auth.logout',
            path: requestPath(request),
          }),
        ),
      ),
    );
});

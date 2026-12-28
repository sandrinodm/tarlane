import { requestPath } from '@tarlane/workers';
import { Effect } from 'effect';

import type { OAuthProvider } from './oauth-state.server.ts';

import { CurrentRequest } from '../runtime/request.server.ts';
import { AuditLogs } from '../services/audit-logs.service.ts';
import { nowSeconds } from '../utils.server.ts';

/**
 * Message logged when a login or callback audit event cannot be written. The login itself continues
 * or ends as it would without the audit write.
 */
const AUDIT_LOG_FAILED_MESSAGE = 'auth audit log failed';

/**
 * Logs a structured login failure warning.
 */
export const logLoginFailure = Effect.fnUntraced(function* (
  provider: OAuthProvider,
  reason: string,
  actorLabel: string | null,
  targetUserId: string | null,
) {
  const current = yield* CurrentRequest;
  const request = yield* current.request;
  yield* Effect.logWarning('auth login failed').pipe(
    Effect.annotateLogs({
      event: 'auth.login.failure',
      actorLabel,
      ipAddress: yield* current.ipAddress,
      path: requestPath(request),
      provider,
      reason,
      targetUserId,
      userAgent: yield* current.userAgent,
    }),
  );
});

/**
 * Writes a best-effort login failure audit event. A failure is logged and swallowed: it must never
 * turn into a login failure of its own.
 */
export const safeAuditLoginFailure = Effect.fnUntraced(function* (
  provider: OAuthProvider,
  reason: string,
  actorLabel: string | null = null,
  targetUserId: string | null = null,
) {
  const current = yield* CurrentRequest;
  const request = yield* current.request;
  const audit = yield* AuditLogs;
  yield* audit
    .writeAuth({
      eventType: 'auth.login.failure',
      actorUserId: null,
      actorLabel,
      targetUserId,
      provider,
      reason,
      ipAddress: yield* current.ipAddress,
      userAgent: yield* current.userAgent,
      now: yield* nowSeconds,
    })
    .pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logError(AUDIT_LOG_FAILED_MESSAGE, cause).pipe(
          Effect.annotateLogs({
            event: 'auth.audit_log.failed',
            auditEventType: 'auth.login.failure',
            path: requestPath(request),
            provider,
            reason,
          }),
        ),
      ),
    );
});

/**
 * Writes a best-effort login success audit event.
 */
export const safeAuditLoginSuccess = Effect.fnUntraced(function* (input: {
  provider: OAuthProvider;
  userId: string;
  actorLabel: string;
  identityId: string;
  now: number;
}) {
  const { provider, userId, actorLabel, identityId, now } = input;
  const current = yield* CurrentRequest;
  const request = yield* current.request;
  const audit = yield* AuditLogs;
  yield* audit
    .writeAuth({
      eventType: 'auth.login.success',
      actorUserId: userId,
      actorLabel,
      targetUserId: userId,
      provider,
      identityId,
      ipAddress: yield* current.ipAddress,
      userAgent: yield* current.userAgent,
      now,
    })
    .pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logError(AUDIT_LOG_FAILED_MESSAGE, cause).pipe(
          Effect.annotateLogs({
            event: 'auth.audit_log.failed',
            auditEventType: 'auth.login.success',
            path: requestPath(request),
            provider,
          }),
        ),
      ),
    );
});

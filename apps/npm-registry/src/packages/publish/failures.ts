import type { Cause } from 'effect';

import { generatePrefixedId } from '@tarlane/db';
import { Database, DatabaseError, isUniqueConstraintViolation } from '@tarlane/db/d1';
import { StorageError } from '@tarlane/storage';
import { Effect, Predicate, Schema } from 'effect';

import type { ActivatePublishInput, PublishErrorCode } from './types.ts';

import { RegistryError } from '../../runtime/errors.ts';
import { unixSeconds } from '../../runtime/time.ts';
import { PublishActivationError } from './types.ts';

/**
 * Client-facing reason for unexpected activation failures.
 */
const GENERIC_ACTIVATION_REASON = 'failed to activate package publish';

/**
 * Lowest HTTP status treated as a server-side failure.
 */
const SERVER_ERROR_MIN_STATUS = 500;

/**
 * Structural guard matching {@link PublishActivationError} values.
 */
const isPublishActivationError = Schema.is(PublishActivationError);

/**
 * Structural guard matching {@link RegistryError} values.
 */
const isRegistryError = Schema.is(RegistryError);

/**
 * Structural guard matching {@link DatabaseError} values.
 */
const isDatabaseError = Schema.is(DatabaseError);

/**
 * Structural guard matching {@link StorageError} values.
 */
const isStorageError = Schema.is(StorageError);

/**
 * Encoder serializing audit payloads as JSON text without calling global `JSON.stringify`.
 */
const encodeAuditPayload = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * Builds the 400 `publish_invalid` failure for a publish the registry rejects as malformed.
 */
export function invalid(reason: string): RegistryError {
  return failure(400, 'publish_invalid', reason, 'E_PUBLISH_INVALID');
}

/**
 * Builds a registry failure with the given status, error name, reason and code.
 */
export function failure(
  status: number,
  error: string,
  reason: string,
  code: PublishErrorCode,
): RegistryError {
  return RegistryError.create(status, error, reason, code);
}

/**
 * Marks a publish attempt row as failed with the error code and stored message.
 */
export const markPublishAttemptFailed = Effect.fnUntraced(function* (
  attemptId: string,
  activationError: PublishActivationError,
): Effect.fn.Return<void, DatabaseError, Database> {
  const database = yield* Database;
  const finishedAt = yield* unixSeconds;
  yield* database.query(
    'publishAttempts.failed',
    (db) =>
      db`UPDATE "npm_publish_attempts" SET "status" = ${'failed'}, "error_code" = ${activationError.code}, "error_message" = ${storedErrorMessage(activationError) ?? null}, "finished_at" = ${finishedAt}
WHERE "npm_publish_attempts"."id" = ${attemptId}`,
  );
});

/**
 * Message kept in the attempt row and audit log. For the generic activation failure that is the
 * diagnostic, because the client-facing reason says nothing about the cause.
 */
function storedErrorMessage(activationError: PublishActivationError): string | undefined {
  return activationError.reason === GENERIC_ACTIVATION_REASON
    ? activationError.diagnostic
    : activationError.reason;
}

/**
 * Fails with an activation error, logging the underlying cause first when the failure is a
 * server-side 5xx so storage and database outages are visible.
 */
export function failActivation(
  activationError: PublishActivationError,
  cause: Cause.Cause<unknown>,
): Effect.Effect<never, PublishActivationError> {
  const fail = Effect.fail(activationError);
  if (activationError.status < SERVER_ERROR_MIN_STATUS) {
    return fail;
  }

  const annotate =
    activationError.attemptId === undefined
      ? Effect.annotateLogs({ event: 'npm.publish.activation_failed' })
      : Effect.annotateLogs({
          event: 'npm.publish.activation_failed',
          attemptId: activationError.attemptId,
        });
  return Effect.logError('npm publish activation failed', cause).pipe(
    annotate,
    Effect.andThen(fail),
  );
}

/**
 * Classifies an activation failure into the publish error envelope.
 *
 * Duplicate-version races surface as 409 conflicts, registry errors keep their status, and storage
 * failures become a generic 500 whose diagnostic message is recorded only in the attempt row and
 * audit log.
 */
export function activationFailure(
  error: unknown,
  attemptId: string | undefined,
): PublishActivationError {
  const attempt = attemptId === undefined ? {} : { attemptId };
  if (isPublishActivationError(error)) {
    return error;
  }

  if (isRegistryError(error)) {
    return new PublishActivationError({
      status: error.status,
      error: error.error,
      reason: error.reason,
      code: error.code ?? 'E_STORAGE_FAILED',
      ...attempt,
    });
  }

  if (isVersionConflict(error)) {
    return new PublishActivationError({
      status: 409,
      error: 'conflict',
      reason: 'package version already exists',
      code: 'E_VERSION_EXISTS',
      ...attempt,
    });
  }

  return new PublishActivationError({
    status: 500,
    error: 'storage_error',
    reason: GENERIC_ACTIVATION_REASON,
    code: 'E_STORAGE_FAILED',
    diagnostic: diagnosticMessage(error),
    ...attempt,
  });
}

/**
 * Detects duplicate version races raised by D1 during the atomic activation batch.
 */
function isVersionConflict(error: unknown): boolean {
  return (
    isDatabaseError(error) &&
    isUniqueConstraintViolation(error) &&
    diagnosticMessage(error).toLowerCase().includes('npm_package_versions')
  );
}

/**
 * Extracts the underlying driver message from a storage failure.
 */
function diagnosticMessage(error: unknown): string {
  const cause = isDatabaseError(error) || isStorageError(error) ? error.cause : error;
  return Predicate.isError(cause) ? cause.message : 'unknown publish activation error';
}

/**
 * Writes a registry audit event for failed package publish activation.
 */
export const writePublishFailureAuditLog = Effect.fnUntraced(function* (
  input: ActivatePublishInput,
  attemptId: string | null,
  activationError: PublishActivationError,
): Effect.fn.Return<void, never, Database> {
  const errorMessage = storedErrorMessage(activationError);
  const payload =
    attemptId === null
      ? {
          errorCode: activationError.code,
          errorMessage,
        }
      : {
          attemptId,
          errorCode: activationError.code,
          errorMessage,
        };

  const database = yield* Database;
  const createdAt = yield* unixSeconds;
  yield* database
    .query(
      'auditLogs.insertPublishFailure',
      (db) =>
        db`INSERT INTO "audit_logs" ${db.insert({
          id: generatePrefixedId('evt'),
          eventType: 'npm.package.publish.failure',
          actorType: input.tokenId === null ? 'system' : 'token',
          actorTokenId: input.tokenId,
          actorLabel: input.actor ?? input.tokenId,
          targetType: 'artifact',
          targetId: input.publish.packageName,
          artifactKind: 'npm_package',
          artifactName: input.publish.packageName,
          artifactReference: input.publish.version,
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
          payloadJson: encodeAuditPayload(payload),
          createdAt,
        })}`,
    )
    .pipe(Effect.ignore);
});

/**
 * Creates the npm envelope for malformed JSON.
 */
export function malformedJson(): RegistryError {
  return invalid('request body must be valid JSON');
}

/**
 * Creates the size failure for metadata that would exceed the parser budget.
 */
export function metadataTooLarge(): RegistryError {
  return failure(
    413,
    'payload_too_large',
    'publish metadata exceeds the buffered metadata limit',
    'E_PAYLOAD_TOO_LARGE',
  );
}

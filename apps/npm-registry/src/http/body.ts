import { IncomingRequest, readBodyText } from '@tarlane/workers';
import { Duration, Effect, Schema } from 'effect';

import { RegistryError } from '../runtime/errors.ts';

export { contentLengthExceeds } from '@tarlane/workers';

/**
 * Wall-clock limit for reading a small JSON body.
 */
export const JSON_BODY_READ_TIMEOUT_MS = 30_000;

/**
 * Wall-clock limit for reading publish documents and whole packuments, which are parsed as a
 * stream.
 */
export const PUBLISH_BODY_READ_TIMEOUT_MS = 60_000;

/**
 * Error envelope fields used when a request body is not valid JSON.
 */
export type InvalidJsonBodyError = {
  /**
   * Route-specific error family for malformed JSON.
   */
  error: string;

  /**
   * Route-specific error code for malformed JSON.
   */
  code: string;
};

/**
 * Decodes a JSON string into a typed JSON value.
 */
const decodeJsonText = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));

/**
 * Fails a body read with a 408 when it takes longer than `timeoutMs`, so a client cannot hold a
 * request open by sending slowly.
 */
export function withBodyReadTimeout<A, E, R>(
  read: Effect.Effect<A, E, R>,
  timeoutMs: number,
): Effect.Effect<A, E | RegistryError, R> {
  return read.pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(timeoutMs),
      orElse: () =>
        Effect.fail(
          RegistryError.create(
            408,
            'request_timeout',
            'request body read timed out',
            'E_REQUEST_TIMEOUT',
          ),
        ),
    }),
  );
}

/**
 * Reads and parses the incoming request JSON body within a byte limit.
 *
 * Oversized bodies fail with the shared 413 envelope; malformed JSON fails with the caller's
 * route-specific 400 error family. npm sends bulk payloads gzip-encoded, so the limit applies to
 * the decoded bytes.
 */
export const readJsonBody = Effect.fnUntraced(function* (
  maxBytes: number,
  invalid: InvalidJsonBodyError,
) {
  const request = yield* IncomingRequest;
  const text = yield* readBodyText(request, maxBytes, { gunzip: true }).pipe(
    Effect.catchTags({
      BodyTooLarge: () =>
        RegistryError.create(
          413,
          'payload_too_large',
          'request body exceeds configured limit',
          'E_PAYLOAD_TOO_LARGE',
        ),
      BodyUnreadable: () =>
        RegistryError.create(400, invalid.error, 'request body could not be decoded', invalid.code),
    }),
  );
  return yield* decodeJsonText(text).pipe(
    Effect.mapError(() =>
      RegistryError.create(400, invalid.error, 'request body must be valid JSON', invalid.code),
    ),
  );
});

/**
 * Reads a size-limited JSON body like {@link readJsonBody} and decodes it with a schema.
 *
 * A body that is valid JSON but does not fit the schema fails with a 400 in the caller's error
 * family and code, carrying `invalidShapeReason` as its message; size and syntax failures are the
 * ones {@link readJsonBody} reports.
 */
export const readJsonBodyAs = Effect.fnUntraced(function* <S extends Schema.Decoder<unknown>>(
  schema: S,
  maxBytes: number,
  invalid: InvalidJsonBodyError,
  invalidShapeReason: string,
) {
  const body = yield* readJsonBody(maxBytes, invalid);
  return yield* Schema.decodeEffect(schema)(body).pipe(
    Effect.mapError(() =>
      RegistryError.create(400, invalid.error, invalidShapeReason, invalid.code),
    ),
  );
});

import { Schema } from 'effect';

import { errorResponse } from '../http/errors.ts';

/**
 * An npm-compatible failure that maps directly onto the registry error envelope.
 *
 * Domain code fails with this error for every client-visible outcome, so route handlers never build
 * error responses by hand. Infrastructure failures stay as `DatabaseError` or `StorageError` and
 * surface as 500 responses.
 */
export class RegistryError extends Schema.TaggedError<RegistryError>()('RegistryError', {
  /**
   * HTTP status code returned to the client.
   */
  status: Schema.Number,

  /**
   * Machine-readable error family, such as `not_found` or `forbidden`.
   */
  error: Schema.String,

  /**
   * Safe human-readable explanation.
   */
  reason: Schema.String,

  /**
   * Optional precise registry error code.
   */
  code: Schema.optionalKey(Schema.String),
}) {
  /**
   * Serializes the failure into the shared JSON error envelope.
   */
  toResponse(): Response {
    return errorResponse(this.status, this.error, this.reason, this.code);
  }

  /**
   * Builds a failure from explicit envelope fields.
   */
  static create(status: number, error: string, reason: string, code?: string): RegistryError {
    return new RegistryError(
      code === undefined ? { status, error, reason } : { status, error, reason, code },
    );
  }

  /**
   * Missing or invalid registry bearer token.
   */
  static unauthorized(): RegistryError {
    return RegistryError.create(401, 'unauthorized', 'authentication required', 'E_AUTH_REQUIRED');
  }

  /**
   * Authenticated token lacks the needed permission.
   */
  static forbidden(reason: string): RegistryError {
    return RegistryError.create(403, 'forbidden', reason, 'E_FORBIDDEN');
  }

  /**
   * Route-level not-found failure.
   */
  static notFound(reason: string): RegistryError {
    return RegistryError.create(404, 'not_found', reason, 'E_ROUTE_NOT_FOUND');
  }
}

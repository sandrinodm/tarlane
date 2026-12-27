import { Schema } from 'effect';
import { HttpApiSchema } from 'effect/http-api';

/**
 * JSON error envelope returned by every registry failure (mirrors `ErrorResponse` in
 * `http/errors.ts`).
 *
 * It documents the failures. The edge renders them itself from `RegistryError`, so a status that is
 * missing from an endpoint's list is still answered correctly.
 */
export const RegistryErrorBody = Schema.Struct({
  /**
   * Human-readable error message printed by the npm CLI.
   */
  error: Schema.String.annotate({
    description: 'Human-readable message, as printed by the npm CLI.',
  }),

  /**
   * Duplicate human-readable reason expected by legacy npm clients.
   */
  reason: Schema.String.annotate({ description: 'Same message as error.' }),

  /**
   * Machine-readable error family identifier.
   */
  type: Schema.String.annotate({ description: 'Machine-readable error family.' }),

  /**
   * HTTP status code echoed in the JSON error payload.
   */
  statusCode: Schema.Int,

  /**
   * Optional registry-specific machine-readable error code.
   */
  code: Schema.optionalKey(Schema.String),
}).annotate({ identifier: 'ErrorResponse' });

/**
 * The error body declared for one HTTP status.
 */
const registryError = (status: number) => RegistryErrorBody.pipe(HttpApiSchema.status(status));

/**
 * Error bodies for the given statuses, in the order they are listed.
 */
export const registryErrors = (...statuses: ReadonlyArray<number>) => statuses.map(registryError);

/**
 * Single-message body of OIDC token exchange failures, which use npm's `{ message }` envelope
 * instead of the registry error envelope.
 */
const OidcMessageBody = Schema.Struct({
  /**
   * Human-readable OIDC token exchange error message.
   */
  message: Schema.String.annotate({ description: 'Human-readable exchange error message.' }),
}).annotate({ identifier: 'OidcExchangeMessage' });

/**
 * OIDC exchange failure bodies for the given statuses.
 */
export const oidcMessageErrors = (...statuses: ReadonlyArray<number>) =>
  statuses.map((status) => OidcMessageBody.pipe(HttpApiSchema.status(status)));

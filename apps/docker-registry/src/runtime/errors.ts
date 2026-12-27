import { Schema } from 'effect';

import { dockerError } from '../http/errors.ts';

/**
 * A Docker Distribution API failure that maps onto the `errors` envelope.
 *
 * Domain code fails with this error for every client-visible outcome. Infrastructure failures stay
 * as `DatabaseError` or `StorageError` and surface as `UNKNOWN` 500 responses.
 */
export class DockerRegistryError extends Schema.TaggedError<DockerRegistryError>()(
  'DockerRegistryError',
  {
    /**
     * HTTP status returned to the client.
     */
    status: Schema.Number,

    /**
     * Distribution error code, such as `MANIFEST_UNKNOWN`.
     */
    code: Schema.String,

    /**
     * Human-readable error message.
     */
    message: Schema.String,

    /**
     * Optional structured error detail, such as missing blob digests.
     */
    detail: Schema.optionalKey(Schema.Unknown),

    /**
     * Extra response headers, such as an auth challenge.
     */
    headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  },
) {
  /**
   * Serializes the failure into the Docker error envelope.
   */
  toResponse(): Response {
    const response = dockerError(this.status, this.code, this.message, this.detail);
    for (const [name, value] of Object.entries(this.headers ?? {})) {
      response.headers.set(name, value);
    }

    return response;
  }

  /**
   * Builds a failure from explicit envelope fields.
   */
  static create(
    status: number,
    code: string,
    message: string,
    extras: { detail?: unknown; headers?: Record<string, string> } = {},
  ): DockerRegistryError {
    if (extras.detail !== undefined && extras.headers !== undefined) {
      return new DockerRegistryError({
        status,
        code,
        message,
        detail: extras.detail,
        headers: extras.headers,
      });
    }

    if (extras.detail !== undefined) {
      return new DockerRegistryError({ status, code, message, detail: extras.detail });
    }

    if (extras.headers !== undefined) {
      return new DockerRegistryError({ status, code, message, headers: extras.headers });
    }

    return new DockerRegistryError({ status, code, message });
  }
}

/**
 * Failure for a publication the scheduled cleanup won: the request stalled past the object's
 * deletion grace and its object was retired first. Nothing was published and retrying the request
 * succeeds (it writes a new object). `503` with `Retry-After` is the status Docker (any 5xx on a
 * layer upload), containerd 2 and BuildKit (a single 503 on any request) retry on their own.
 */
export function publicationRetryFailure(): DockerRegistryError {
  return DockerRegistryError.create(
    503,
    'UNAVAILABLE',
    'registry storage was busy; retry the request',
    {
      headers: { 'Retry-After': '1' },
    },
  );
}

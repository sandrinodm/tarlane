import { dockerHeaders } from './headers.ts';

/**
 * Docker Distribution error object.
 */
type DockerErrorBody = {
  /**
   * Errors value.
   */
  errors: Array<{
    code: string;
    message: string;
    detail?: unknown;
  }>;
};

/**
 * Builds a Docker Distribution-compatible JSON error response.
 */
export function dockerError(
  status: number,
  code: string,
  message: string,
  detail?: unknown,
): Response {
  const error: DockerErrorBody['errors'][number] = { code, message };
  if (detail !== undefined) {
    error.detail = detail;
  }

  return new Response(
    JSON.stringify({
      errors: [error],
    } satisfies DockerErrorBody),
    {
      status,
      headers: dockerHeaders({
        'Content-Type': 'application/json; charset=utf-8',
      }),
    },
  );
}

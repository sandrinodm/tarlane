import { Effect } from 'effect';

import { dockerHeaders } from '../../http/headers.ts';

/**
 * Docker Distribution API base route: `GET` and `HEAD /v2/`.
 *
 * The answer is static and needs no service, so the app can serve it even when the Worker has no
 * bindings (unit tests, tools); the type says so.
 */
export function baseRoute(method: string, path: string): Effect.Effect<Response> | null {
  return (method === 'GET' || method === 'HEAD') && path === '/v2/' ? versionCheck : null;
}

/**
 * The version check response: an empty JSON object with the API version header.
 */
const versionCheck = Effect.sync(
  () =>
    new Response('{}', {
      status: 200,
      headers: dockerHeaders({
        'Content-Type': 'application/json; charset=utf-8',
      }),
    }),
);

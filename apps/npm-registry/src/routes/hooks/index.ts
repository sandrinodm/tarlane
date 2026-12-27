import { Effect } from 'effect';

import { requireFreshToken, requireToken } from '../../auth/tokens.ts';
import { JSON_BODY_READ_TIMEOUT_MS, readJsonBody, withBodyReadTimeout } from '../../http/body.ts';
import { noStoreCacheHeaders } from '../../http/cache.ts';
import { requireHookOwner, requireOwnHook } from '../../packages/hooks/access.ts';
import {
  createHook,
  deleteHook,
  getHook,
  listHooks,
  updateHook,
} from '../../packages/hooks/index.ts';
import { RegistryConfig } from '../../runtime/config.ts';
import { queryInteger } from '../../runtime/query.ts';

/**
 * Largest page `npm hook ls` may request.
 */
const MAX_HOOK_PAGE = 100;

/**
 * Page size when the client sends no `limit`.
 */
const DEFAULT_HOOK_PAGE = 25;

/**
 * Maximum decoded JSON body size for hook create and update requests (16 KiB).
 */
const MAX_HOOK_BODY_BYTES = 16 * 1024;

/**
 * Handles `POST /-/npm/v1/hooks/hook`.
 */
export const handleCreateHook = withBody(
  (token) => requireHookOwner(token),
  (token, body) => createHook(token, body),
);

/**
 * Handles `GET /-/npm/v1/hooks`: the caller's hooks, one page of them.
 */
export const handleListHooks = Effect.fn('handleListHooks')(function* (
  limitParam: string | undefined,
  offsetParam: string | undefined,
  packageParam: string | undefined,
) {
  const token = yield* requireToken;
  const limit = Math.min(Math.max(queryInteger(limitParam, DEFAULT_HOOK_PAGE), 1), MAX_HOOK_PAGE);
  const offset = Math.max(queryInteger(offsetParam, 0), 0);
  const result = yield* listHooks(token, { name: packageParam ?? null, limit, offset });
  return json({ ...result, urls: {} });
});

/**
 * Handles `GET /-/npm/v1/hooks/hook/:id`.
 */
export const handleGetHook = (id: string) =>
  requireToken.pipe(
    Effect.flatMap((token) => getHook(token, id)),
    Effect.map(json),
  );

/**
 * Handles `PUT /-/npm/v1/hooks/hook/:id`.
 */
export const handleUpdateHook = (id: string) =>
  withBody(
    (token) => requireOwnHook(token, id, true),
    (token, body) => updateHook(token, id, body),
  );

/**
 * Handles `DELETE /-/npm/v1/hooks/hook/:id`.
 */
export const handleDeleteHook = (id: string) =>
  requireToken.pipe(
    Effect.flatMap((token) => deleteHook(token, id)),
    Effect.map(json),
  );

/**
 * Authenticates, authorizes before reading the bounded JSON body, re-verifies token freshness, and
 * runs a hook mutation.
 */
function withBody<A, E1, R1, E2, R2>(
  authorize: (token: Effect.Success<typeof requireToken>) => Effect.Effect<unknown, E1, R1>,
  run: (token: Effect.Success<typeof requireToken>, body: unknown) => Effect.Effect<A, E2, R2>,
) {
  return Effect.gen(function* () {
    const token = yield* requireToken;
    yield* authorize(token);
    const { maxJsonBodyBytes } = yield* RegistryConfig;
    const body = yield* withBodyReadTimeout(
      readJsonBody(Math.min(maxJsonBodyBytes, MAX_HOOK_BODY_BYTES), {
        error: 'invalid_request',
        code: 'E_HOOK_INVALID',
      }),
      JSON_BODY_READ_TIMEOUT_MS,
    );
    const freshToken = yield* requireFreshToken;
    return json(yield* run(freshToken, body));
  });
}

/**
 * JSON response without caching.
 */
function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: noStoreCacheHeaders() });
}

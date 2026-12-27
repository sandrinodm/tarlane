import { extractBearerToken } from '@tarlane/credentials';
import { runInBackground } from '@tarlane/workers';
import { Effect } from 'effect';

import { authenticateIncomingRequest } from '../auth/tokens.ts';
import { noStoreCacheHeaders } from '../http/cache.ts';
import { errorResponse } from '../http/errors.ts';
import { dispatchHookDeliveries } from '../packages/hooks/index.ts';
import { OIDC_INSTALL_EXCHANGE_PATH } from '../routes/oidc/contract.ts';
import { RegistryConfig } from '../runtime/config.ts';

/**
 * Enforces registry-wide authentication when the deployment requires it.
 *
 * Returns a 401 response for anonymous or invalid callers and `null` when the request may continue
 * to its route. Both edges share this gate.
 */
export const registryAuthGate = Effect.fn('registryAuthGate')(function* (request: Request) {
  const { requireAuth } = yield* RegistryConfig;
  if (!requireAuth) {
    return null;
  }

  const token = yield* authenticateIncomingRequest;
  if (token !== null) {
    return null;
  }

  yield* Effect.logWarning('registry authentication failed').pipe(
    Effect.annotateLogs({ event: 'registry.auth.failure', reason: authFailureReason(request) }),
  );
  return authRequiredResponse();
});

/**
 * Whether a request method can change registry state.
 */
export function isWriteMethod(method: string): boolean {
  return method === 'PUT' || method === 'POST' || method === 'DELETE';
}

/**
 * Checks whether a request targets an OIDC token exchange route.
 *
 * The publish and install exchanges authenticate with provider OIDC bearer tokens, not registry
 * tokens, so they keep their route-local authentication. `path` is the path the router matches, so
 * the exemption and the route can never disagree about which request this is.
 */
export function isOidcExchangePath(path: string): boolean {
  return (
    path.startsWith('/-/npm/v1/oidc/token/exchange/package/') || path === OIDC_INSTALL_EXCHANGE_PATH
  );
}

/**
 * Delivers hooks for the changes a write just made, after the response.
 *
 * Writes add rows to the change feed. The hourly cron catches changes made outside this Worker. A
 * failed dispatch is logged and never reaches the response.
 */
export const dispatchHooksAfterWrite = runInBackground(
  dispatchHookDeliveries().pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning('hook dispatch failed', cause).pipe(
        Effect.annotateLogs({ event: 'npm.hooks.dispatch_failed' }),
      ),
    ),
  ),
);

/**
 * Classifies an authentication failure without exposing bearer-token contents.
 */
function authFailureReason(request: Request): 'invalid_bearer_token' | 'missing_bearer_token' {
  return extractBearerToken(request.headers.get('Authorization')) === null
    ? 'missing_bearer_token'
    : 'invalid_bearer_token';
}

/**
 * Builds the registry-wide authentication failure response.
 */
function authRequiredResponse(): Response {
  const response = errorResponse(401, 'unauthorized', 'authentication required', 'E_AUTH_REQUIRED');
  const headers = noStoreCacheHeaders();
  for (const [name, value] of headers) {
    response.headers.set(name, value);
  }

  return response;
}

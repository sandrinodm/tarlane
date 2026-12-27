import { Database } from '@tarlane/db/d1';
import { Effect } from 'effect';

import type { DockerSettings } from '../runtime/config.ts';
import type { AuthenticatedBearer, MemberRepositoryGrant } from './bearer.ts';
import type { RequiredScope } from './request-scopes.ts';
import type { DockerAccess } from './scopes.ts';

import { dockerHeaders } from '../http/headers.ts';
import { DockerConfig } from '../runtime/config.ts';
import { DockerRegistryError } from '../runtime/errors.ts';
import { webRequest } from '../runtime/request.ts';
import { authenticateIncomingBearer, loadMemberGrants, RequestAuth } from './request-auth.ts';
import { requiredScopeForRequest, routeDescriptors } from './request-scopes.ts';
import { grantedAccessForScopes, hasRequiredAccess, hasRequiredRegistryAccess } from './scopes.ts';

/**
 * Builds the Docker bearer challenge advertised to clients.
 *
 * Several scopes, as a cross-repository mount needs, go space-separated into one `scope` parameter:
 * RFC 7235 allows each parameter once per challenge, and clients that keep only one `scope` would
 * request too little access. An `error` such as `insufficient_scope` tells the client its token was
 * valid but too narrow, so it should request a new token with the listed scopes.
 */
export function bearerChallenge(
  settings: Pick<DockerSettings, 'publicUrl' | 'service'>,
  scope?: string | Array<string>,
  error?: string,
): string {
  const params = [`realm="${settings.publicUrl}/v2/token"`, `service="${settings.service}"`];
  const scopes = (typeof scope === 'string' ? [scope] : (scope ?? [])).filter(
    (value) => value.length > 0,
  );
  if (scopes.length > 0) {
    params.push(`scope="${scopes.join(' ')}"`);
  }

  if (error !== undefined) {
    params.push(`error="${error}"`);
  }

  return `Bearer ${params.join(',')}`;
}

/**
 * Enforces Docker bearer authentication and repository scopes on `/v2/` routes.
 *
 * Succeeds with null when the request may continue to its route and fails with
 * `DockerRegistryError` for every denial. The caller skips the gate when the Worker has no
 * bindings, so the version endpoint stays reachable from Worker-less unit tests.
 */
export const dockerAuthGate = Effect.gen(function* () {
  const request = yield* webRequest;
  const url = new URL(request.url);
  // The app routes on this same raw pathname (see dockerHttpApp), so the gate and
  // every handler always agree on which route a request reaches.
  const path = url.pathname;
  if (path === '/v2/token' || !path.startsWith('/v2/')) {
    return null;
  }

  // No registry route contains a percent escape (names, tags, digests and
  // upload ids are plain ASCII), so an escaped path can only be an attempt to
  // reach a handler through a different spelling: refuse it before any lookup.
  if (path.includes('%')) {
    return yield* DockerRegistryError.create(404, 'NOT_FOUND', 'registry route not found');
  }

  const config = yield* DockerConfig;
  if (yield* isAnonymousReadAllowed(config.requireAuth, request.method, path)) {
    return null;
  }

  if (isAnonymousVersionCheck(request.method, path, request.headers.get('Authorization'))) {
    return null;
  }

  const { required, challenge } = requiredScopeForRequest(request.method, path, url.searchParams);
  const challengeScopes = challenge.map((scope) => scope.scope);
  const bearer = yield* authenticateIncomingBearer;
  if (bearer === null) {
    return yield* DockerRegistryError.create(401, 'UNAUTHORIZED', 'authentication required', {
      headers: { 'WWW-Authenticate': bearerChallenge(config, challengeScopes) },
    });
  }

  const missing = required.filter((scope) => !bearerSatisfiesScope(bearer.access, scope));
  if (missing.length > 0) {
    return yield* failMissingScopes(bearer, config, missing, challengeScopes);
  }

  if (bearer.restricted) {
    yield* denyUngrantedWrites(required);
  }

  return null;
});

/**
 * Runs the auth gate again with the bearer and grants as they are now. A write calls it after its
 * body has been read and before anything is published, so access that was taken away during a long
 * upload cannot publish.
 */
export const reauthorizeRequest = RequestAuth.use((auth) => auth.refresh).pipe(
  Effect.andThen(dockerAuthGate),
  Effect.asVoid,
);

/**
 * Answers a request whose bearer lacks some required scopes. A 401 with `insufficient_scope` tells
 * the client to request a new token, which is only useful when the credential's grants would cover
 * the missing scopes. Otherwise the request is denied with a 403.
 */
const failMissingScopes = Effect.fnUntraced(function* (
  bearer: AuthenticatedBearer,
  config: DockerSettings,
  missing: Array<RequiredScope>,
  challengeScopes: Array<string>,
) {
  // Member grants decide pushes and deletes for restricted credentials, so a
  // new token could never cover them: deny instead of looping on challenges.
  if (bearer.restricted) {
    yield* denyUngrantedWrites(missing);
  }

  const granted = yield* grantedAccessForScopes(
    bearer.credentialId,
    missing.map((scope) => scope.scope),
  );
  if (missing.every((scope) => bearerSatisfiesScope(granted, scope))) {
    return yield* DockerRegistryError.create(
      401,
      'UNAUTHORIZED',
      'requested access requires a new token',
      {
        headers: {
          'WWW-Authenticate': bearerChallenge(config, challengeScopes, 'insufficient_scope'),
        },
      },
    );
  }

  return yield* DockerRegistryError.create(
    403,
    'DENIED',
    'requested access to the resource is denied',
  );
});

/**
 * Checks whether a request may go without authentication: a GET or HEAD read of manifests, blobs,
 * tags or referrers, when authentication is not required or every repository the path names is
 * public.
 */
const isAnonymousReadAllowed = Effect.fnUntraced(function* (
  requireAuth: boolean,
  method: string,
  path: string,
) {
  if (!shouldAllowAnonymousDockerRequest(method, path)) {
    return false;
  }

  const repositories = [
    ...new Set(routeDescriptors(path).map((descriptor) => descriptor.repository)),
  ];
  return !requireAuth || (yield* allPublicRepositories(repositories));
});

/**
 * Fails with 403 when a restricted bearer needs the registry catalog, which only
 * administrator-owned credentials may list, or when its owner holds no grant for a push or delete
 * scope in the list.
 */
const denyUngrantedWrites = Effect.fnUntraced(function* (scopes: Array<RequiredScope>) {
  if (scopes.some((scope) => scope.type === 'registry' && scope.actions.includes('catalog'))) {
    return yield* DockerRegistryError.create(
      403,
      'DENIED',
      'your account is not allowed to list the registry catalog; ask an administrator',
    );
  }

  const writes = scopes.filter(
    (scope) =>
      scope.type === 'repository' &&
      scope.actions.some((action) => action === 'push' || action === 'delete'),
  );
  const grants = writes.length > 0 ? yield* loadMemberGrants : [];
  for (const scope of writes) {
    if (!grantsCoverRepository(grants, scope.name)) {
      return yield* DockerRegistryError.create(
        403,
        'DENIED',
        `your account does not have push access to ${scope.name}; ` +
          'ask an owner or administrator to grant it',
      );
    }
  }

  return undefined;
});

/**
 * Matches the throwaway token some clients send to `/v2/` after an anonymous token exchange.
 */
const ANONYMOUS_TOKEN =
  /^Bearer anonymous-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Checks for a `/v2/` version check carrying an anonymous token. The base endpoint grants nothing,
 * so it accepts that token, while a missing header or any other invalid token still gets the 401
 * challenge that starts login.
 */
function isAnonymousVersionCheck(
  method: string,
  path: string,
  authorization: string | null,
): boolean {
  const normalizedMethod = method.toUpperCase();
  return (
    path === '/v2/' &&
    (normalizedMethod === 'GET' || normalizedMethod === 'HEAD') &&
    authorization !== null &&
    ANONYMOUS_TOKEN.test(authorization)
  );
}

/**
 * Checks whether a repository or namespace grant covers a repository.
 *
 * A namespace is the first path segment of a multi-segment name, so `team` covers `team/api` and
 * `team/x/y`, including repositories that do not exist yet, but not a single-segment repository
 * named `team`.
 */
export function grantsCoverRepository(
  grants: Array<MemberRepositoryGrant>,
  repository: string,
): boolean {
  const separator = repository.indexOf('/');
  const namespace = separator === -1 ? null : repository.slice(0, separator);
  return grants.some(
    (grant) =>
      grant.repositoryName === repository || (namespace !== null && grant.namespace === namespace),
  );
}

/**
 * Checks whether a GET or HEAD request only reads manifests, blobs, tags or referrers, the routes
 * anonymous clients may use when their repositories are public.
 */
export function shouldAllowAnonymousDockerRequest(method: string, path: string): boolean {
  const normalizedMethod = method.toUpperCase();
  if (normalizedMethod !== 'GET' && normalizedMethod !== 'HEAD') {
    return false;
  }

  const descriptors = routeDescriptors(path);
  return (
    descriptors.length > 0 &&
    descriptors.every(
      (descriptor) =>
        descriptor.kind === 'manifest' ||
        descriptor.kind === 'blob' ||
        descriptor.kind === 'tags' ||
        descriptor.kind === 'referrers',
    )
  );
}

/**
 * Checks whether a repository is marked public for anonymous pulls.
 */
const isPublicRepository = Effect.fnUntraced(function* (repository: string) {
  const database = yield* Database;
  const row = yield* database.d1('dockerRepositories.visibility', (d1) =>
    d1
      .prepare('SELECT visibility FROM docker_repositories WHERE name = ?')
      .bind(repository)
      .first<{ visibility: string }>(),
  );
  return row?.visibility === 'public';
});

/**
 * Checks that a path names at least one repository and all of them are public.
 */
const allPublicRepositories = Effect.fnUntraced(function* (repositories: Array<string>) {
  if (repositories.length === 0) {
    return false;
  }

  for (const repository of repositories) {
    if (!(yield* isPublicRepository(repository))) {
      return false;
    }
  }

  return true;
});

/**
 * Checks whether a bearer's access covers every action of one required scope.
 */
function bearerSatisfiesScope(access: Array<DockerAccess>, required: RequiredScope): boolean {
  if (required.type === 'registry') {
    return required.actions.every((action) => hasRequiredRegistryAccess(access, action));
  }

  return hasRequiredAccess(access, required.name, required.actions);
}

/**
 * Builds headers for a successful Docker token response.
 */
export function tokenResponseHeaders(extra?: HeadersInit): Headers {
  return dockerHeaders({
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    'Content-Type': 'application/json; charset=utf-8',
    ...Object.fromEntries(new Headers(extra)),
  });
}

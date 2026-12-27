import { parseDigest, parseRepositoryName } from '@tarlane/oci';

import type { DockerScopeAction } from './scopes.ts';

import {
  matchBlobPath,
  matchManifestPath,
  matchReferrersPath,
  matchTagsPath,
  matchUploadPath,
} from '../routes/path.ts';
import { scopeString } from './scopes.ts';

/**
 * A scope a request needs, with the parts the access check and the challenge use.
 */
export type RequiredScope = {
  /**
   * `repository` for a repository scope, `registry` for the catalog scope.
   */
  type: 'repository' | 'registry';

  /**
   * Repository name, or `catalog` for the registry scope.
   */
  name: string;

  /**
   * Actions the request needs on the scope.
   */
  actions: Array<DockerScopeAction>;

  /**
   * The scope in token-service form, such as `repository:team/api:pull`.
   */
  scope: string;
};

/**
 * Scopes a request needs, split into what decides access and what a challenge also advertises.
 */
export type RequestScopes = {
  /**
   * Scopes the bearer must hold; a missing one denies the request.
   */
  required: Array<RequiredScope>;

  /**
   * Scopes a 401 challenge lists: the required ones plus advisory scopes, such as the source
   * repository of a cross-repository mount, that let a client mount when it can but never deny the
   * request when it cannot.
   */
  challenge: Array<RequiredScope>;
};

/**
 * Resolves the scopes a request needs.
 */
export function requiredScopeForRequest(
  method: string,
  path: string,
  searchParams = new URLSearchParams(),
): RequestScopes {
  if (path === '/v2/') {
    return { required: [], challenge: [] };
  }

  if (path === '/v2/_catalog') {
    const catalog: RequiredScope = {
      type: 'registry',
      name: 'catalog',
      actions: ['catalog'],
      scope: 'registry:catalog:*',
    };
    return { required: [catalog], challenge: [catalog] };
  }

  // Every handler that could serve this path must be authorized, so a path
  // the gate and a handler read differently can never skip the check.
  const scopes = routeDescriptors(path).map((descriptor) =>
    requiredScopesForDescriptor(method, descriptor, searchParams),
  );
  const required = scopes.flatMap((entry) => entry.required);
  return { required, challenge: [...required, ...scopes.flatMap((entry) => entry.advisory)] };
}

/**
 * Scopes one matched route descriptor requires and optionally advertises in a challenge.
 */
type DescriptorScopes = {
  /**
   * Scopes the bearer must hold for this route.
   */
  required: Array<RequiredScope>;

  /**
   * Optional scopes advertised in challenges, such as a cross-repository mount source.
   */
  advisory: Array<RequiredScope>;
};

/**
 * Scopes one matched route needs for the request method.
 */
function requiredScopesForDescriptor(
  method: string,
  descriptor: RouteDescriptor,
  searchParams: URLSearchParams,
): DescriptorScopes {
  const actions = actionsForRoute(method, descriptor.kind);
  if (actions.length === 0) {
    return { required: [], advisory: [] };
  }

  const required: RequiredScope = {
    type: 'repository',
    name: descriptor.repository,
    actions,
    scope: scopeString(descriptor.repository, actions),
  };
  if (method === 'POST' && descriptor.kind === 'upload') {
    const mount = searchParams.get('mount');
    const from = parseRepositoryName(searchParams.get('from') ?? '');
    const isCrossRepositoryMount =
      mount !== null &&
      parseDigest(mount) !== null &&
      from !== null &&
      from !== descriptor.repository;
    if (isCrossRepositoryMount) {
      // Advisory: without source access the upload handler falls back to a
      // normal upload session instead of mounting.
      return {
        required: [required],
        advisory: [
          { type: 'repository', name: from, actions: ['pull'], scope: scopeString(from, ['pull']) },
        ],
      };
    }
  }

  return { required: [required], advisory: [] };
}

/**
 * Lists the actions a route kind needs for an HTTP method. Manifest and blob methods other than PUT
 * and DELETE need `pull`, and a path that resolves to no known route kind needs none.
 */
function actionsForRoute(method: string, kind: string): Array<DockerScopeAction> {
  if (kind === 'manifest') {
    if (method === 'PUT') {
      return ['pull', 'push'];
    }

    if (method === 'DELETE') {
      return ['delete'];
    }

    return ['pull'];
  }

  if (kind === 'blob') {
    return method === 'DELETE' ? ['delete'] : ['pull'];
  }

  if (kind === 'upload') {
    return ['pull', 'push'];
  }

  if (kind === 'tags' || kind === 'referrers') {
    return ['pull'];
  }

  return [];
}

/**
 * A registry route a request path can resolve to.
 */
type RouteDescriptor = {
  /**
   * Repository named by the path.
   */
  repository: string;

  /**
   * Route family that would serve the path.
   */
  kind: 'manifest' | 'blob' | 'upload' | 'tags' | 'referrers';
};

/**
 * Resolves every route a path matches, using the same matchers as the route handlers so
 * authorization always covers the handler that runs.
 */
export function routeDescriptors(path: string): Array<RouteDescriptor> {
  const descriptors: Array<RouteDescriptor> = [];
  const upload = matchUploadPath(path);
  if (upload !== null) {
    descriptors.push({ repository: upload.repository, kind: 'upload' });
  }

  const blob = matchBlobPath(path);
  if (blob !== null) {
    descriptors.push({ repository: blob.repository, kind: 'blob' });
  }

  const manifest = matchManifestPath(path);
  if (manifest !== null) {
    descriptors.push({ repository: manifest.repository, kind: 'manifest' });
  }

  const tags = matchTagsPath(path);
  if (tags !== null) {
    descriptors.push({ repository: tags.repository, kind: 'tags' });
  }

  const referrers = matchReferrersPath(path);
  if (referrers !== null) {
    descriptors.push({ repository: referrers.repository, kind: 'referrers' });
  }

  return descriptors;
}

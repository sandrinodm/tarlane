import { parseRepositoryName } from '@tarlane/oci';

import { dockerError } from '../http/errors.ts';
import {
  matchBlobPath,
  matchManifestPath,
  matchReferrersPath,
  matchTagsPath,
  matchUploadPath,
} from './path.ts';

/**
 * Captures the repository name of a `/v2/<name>/<resource>/...` path.
 */
const REPOSITORY_ROUTE_PATTERN = /^\/v2\/(.+)\/(?:manifests|blobs|tags|referrers)\/.+$/;

/**
 * Builds the response for a request no route handled.
 *
 * A path that names a registry resource means the method is not supported on it (405), a repository
 * route with a name the distribution spec forbids is `NAME_INVALID` (400), and anything else is an
 * unknown route (404).
 */
export function unmatchedResponse(path: string): Response {
  if (isRegistryRoutePath(path)) {
    return dockerError(405, 'UNSUPPORTED', 'the operation is unsupported');
  }

  if (hasInvalidRepositoryName(path)) {
    return dockerError(400, 'NAME_INVALID', 'invalid repository name');
  }

  return dockerError(404, 'NOT_FOUND', 'registry route not found');
}

/**
 * Checks whether a path has the shape of a repository route but a name that the distribution spec
 * does not allow, such as uppercase letters or more than 255 characters, which the spec reports as
 * `NAME_INVALID`.
 */
function hasInvalidRepositoryName(path: string): boolean {
  const match = REPOSITORY_ROUTE_PATTERN.exec(path);
  return match?.[1] !== undefined && parseRepositoryName(match[1]) === null;
}

/**
 * Checks whether a path names a registry resource, so an unhandled request to it is an unsupported
 * method rather than an unknown route.
 */
function isRegistryRoutePath(path: string): boolean {
  return (
    path === '/v2/' ||
    path === '/v2/token' ||
    path === '/v2/_catalog' ||
    matchBlobPath(path) !== null ||
    matchUploadPath(path) !== null ||
    matchManifestPath(path) !== null ||
    matchTagsPath(path) !== null ||
    matchReferrersPath(path) !== null
  );
}

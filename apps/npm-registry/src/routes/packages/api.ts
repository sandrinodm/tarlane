import { Schema } from 'effect';
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from 'effect/http-api';

import { operationDocs } from '../../api/docs.ts';
import { registryErrors } from '../../api/errors.ts';
import {
  AbbreviatedPackument,
  DistTagsResponse,
  FullPackument,
  MetadataUpdateDocument,
  MutationResponse,
  PackageAccessBody,
  PackageVisibilityResponse,
  PublishDocument,
  PublishSuccess,
  VersionManifest,
} from './contract.ts';

/**
 * Path parameter that names a package; scoped names carry an encoded slash.
 */
const name = {
  /**
   * Package name.
   */
  escapedPackageName: Schema.String,
};

/**
 * Package plus the metadata revision a mutation is based on.
 */
const rev = {
  ...name,
  /**
   * Revision the client read.
   */
  rev: Schema.String,
};

/**
 * Package plus a tarball file name.
 */
const tarball = {
  ...name,
  /**
   * Tarball file name.
   */
  tarballName: Schema.String,
};

/**
 * Scoped tarball path: scope segment, then file name.
 */
const scopedTarball = {
  ...name,
  /**
   * Scope segment of the attachment path.
   */
  tarballScope: Schema.String,

  /**
   * Tarball file name.
   */
  tarballName: Schema.String,
};

/**
 * Package plus a dist-tag name.
 */
const tag = {
  ...name,
  /**
   * Dist-tag name.
   */
  tag: Schema.String,
};

/**
 * Tarball bytes, streamed from storage or an upstream.
 */
const tarballBody = HttpApiSchema.StreamUint8Array({ contentType: 'application/octet-stream' });

/**
 * A revalidated request answers 304 with no body.
 */
const notModified = HttpApiSchema.Empty(304);

/**
 * Statuses of the read endpoints besides success.
 */
const readErrors = registryErrors(401, 403, 404, 500);

/**
 * Statuses of the mutation endpoints besides success.
 */
const mutationErrors = registryErrors(400, 401, 403, 404, 409);

/**
 * Documented 401 answer for private packages.
 */
const UNAUTHORIZED_PRIVATE = 'A valid bearer token is required for private packages.';

/**
 * Documented 403 answer for private packages.
 */
const FORBIDDEN_PRIVATE = 'The bearer token cannot read this private package.';

/**
 * Documented 404 answer for an unknown package.
 */
const PACKAGE_NOT_FOUND = 'Package not found.';

/**
 * Documented 401 answer shared by the mutation endpoints.
 */
const AUTH_REQUIRED = 'A valid bearer token is required.';

/**
 * Documented 408 answer shared by the endpoints that read a request body.
 */
const BODY_TIMED_OUT = 'Reading the request body timed out.';

/**
 * Documented 413 answer shared by the endpoints that read a small request body.
 */
const BODY_TOO_LARGE = 'The request body exceeds the size limit.';

/**
 * Documented 409 answer of the dist-tag mutations.
 */
const DIST_TAG_CONFLICT = 'The package kept changing during the request. Try again.';

/**
 * Documented 403 answer for a token that may not publish.
 */
const PUBLISH_FORBIDDEN = 'The bearer token cannot publish this package.';

/**
 * Documented 200 answer of the tarball download endpoints.
 */
const TARBALL_BYTES = 'Tarball bytes.';

/**
 * Documented 304 answer when the caller's ETag still matches.
 */
const TARBALL_CURRENT = 'The caller already has the current tarball object.';

/**
 * Documented 404 answer for an unknown package or tarball.
 */
const TARBALL_NOT_FOUND = 'Package or tarball not found.';

/**
 * Documented 500 answer when storage lacks a tarball that metadata lists.
 */
const TARBALL_MISSING = 'The tarball object is missing from storage.';

/**
 * Documented 200 answer of the unpublish endpoints.
 */
const VERSIONS_UNPUBLISHED = 'The versions were unpublished.';

/**
 * Documented 400 answer for a packument that fails validation.
 */
const PACKUMENT_INVALID = 'The packument is malformed or adds versions.';

/**
 * Documented 409 answer when the revision the client read is stale.
 */
const REVISION_CONFLICT =
  'The package changed since the revision was read, or the tarball version is still active.';

/**
 * Documented 404 answer for a missing package, version or dist-tag.
 */
const TAG_TARGET_NOT_FOUND = 'Package, version, or dist-tag not found.';

/**
 * Documented 200 answer of the dist-tag mutations.
 */
const DIST_TAG_UPDATED = 'The dist-tag was updated.';

/**
 * Documented 400 answer for a bad dist-tag or a removed latest tag.
 */
const DIST_TAG_INVALID = 'The tag or version is invalid, or the latest tag would be removed.';

/**
 * Package metadata, tarball, publish and management group.
 */
export const PackagesGroup = HttpApiGroup.make('packages', { topLevel: true }).add(
  HttpApiEndpoint.get('getPackageMetadata', '/:escapedPackageName', {
    params: name,
    success: [
      FullPackument.pipe(HttpApiSchema.asJson({ contentType: 'application/json' })),
      AbbreviatedPackument.pipe(
        HttpApiSchema.asJson({ contentType: 'application/vnd.npm.install-v1+json' }),
      ),
      notModified,
    ],
    error: registryErrors(401, 403, 404),
  }).annotateMerge(
    operationDocs({
      description:
        'Fetch a full or abbreviated npm package metadata document with private ETag revalidation.',
      responses: {
        200: 'Package metadata document.',
        304: 'The caller already has the current metadata revision.',
        401: UNAUTHORIZED_PRIVATE,
        403: FORBIDDEN_PRIVATE,
        404: PACKAGE_NOT_FOUND,
      },
    }),
  ),
  HttpApiEndpoint.put('publish', '/:escapedPackageName', {
    params: name,
    payload: PublishDocument,
    success: PublishSuccess,
    error: registryErrors(400, 401, 403, 404, 408, 409, 413, 500),
  }).annotateMerge(
    operationDocs({
      description: 'Publish one new npm package version.',
      responses: {
        200: 'Package version was published and activated.',
        400: 'Publish document is malformed or unsupported.',
        401: AUTH_REQUIRED,
        403: PUBLISH_FORBIDDEN,
        404: 'Package or version to deprecate not found, or the package name is not valid.',
        408: BODY_TIMED_OUT,
        409: 'The package version already exists, or the package kept changing.',
        413: 'The tarball or README exceeds configured limits.',
        500: 'The registry could not activate the publish.',
      },
      requestBody: 'npm CouchDB-style publish document.',
    }),
  ),
  HttpApiEndpoint.get('getPackageVersion', '/:escapedPackageName/:versionOrTag', {
    params: { ...name, versionOrTag: Schema.String },
    success: VersionManifest,
    error: registryErrors(401, 403, 404),
  }).annotateMerge(
    operationDocs({
      description:
        'Fetch one npm package version manifest, resolving dist-tags before concrete versions.',
      responses: {
        200: 'Package version manifest.',
        401: UNAUTHORIZED_PRIVATE,
        403: FORBIDDEN_PRIVATE,
        404: 'Package, tag, or version not found.',
      },
    }),
  ),
  HttpApiEndpoint.get('downloadPackageTarball', '/:escapedPackageName/-/:tarballName', {
    params: tarball,
    success: [tarballBody, notModified],
    error: readErrors,
  }).annotateMerge(
    operationDocs({
      description: 'Stream an immutable package tarball with If-None-Match support.',
      responses: {
        200: TARBALL_BYTES,
        304: TARBALL_CURRENT,
        401: UNAUTHORIZED_PRIVATE,
        403: FORBIDDEN_PRIVATE,
        404: TARBALL_NOT_FOUND,
        500: TARBALL_MISSING,
      },
    }),
  ),
  HttpApiEndpoint.get(
    'downloadScopedPackageTarball',
    '/:escapedPackageName/-/:tarballScope/:tarballName',
    {
      params: scopedTarball,
      success: [tarballBody, notModified],
      error: readErrors,
    },
  ).annotateMerge(
    operationDocs({
      description:
        'Stream a tarball requested with the scoped attachment path npm writes at publish time.',
      responses: {
        200: TARBALL_BYTES,
        304: TARBALL_CURRENT,
        401: UNAUTHORIZED_PRIVATE,
        403: FORBIDDEN_PRIVATE,
        404: TARBALL_NOT_FOUND,
        500: TARBALL_MISSING,
      },
    }),
  ),
  HttpApiEndpoint.put('unpublishVersions', '/:escapedPackageName/-rev/:rev', {
    params: rev,
    payload: MetadataUpdateDocument,
    success: MutationResponse,
    error: registryErrors(400, 401, 403, 404, 408, 409, 413, 501),
  }).annotateMerge(
    operationDocs({
      description: 'Unpublish the versions missing from a packument read with write=true.',
      responses: {
        200: VERSIONS_UNPUBLISHED,
        400: PACKUMENT_INVALID,
        401: AUTH_REQUIRED,
        403: PUBLISH_FORBIDDEN,
        404: TARBALL_NOT_FOUND,
        408: BODY_TIMED_OUT,
        409: REVISION_CONFLICT,
        413: BODY_TOO_LARGE,
        501: 'Package owners are managed in the Tarlane dashboard.',
      },
    }),
  ),
  HttpApiEndpoint.delete('unpublishPackage', '/:escapedPackageName/-rev/:rev', {
    params: rev,
    success: MutationResponse,
    error: mutationErrors,
  }).annotateMerge(
    operationDocs({
      description: 'Unpublish every version of a package.',
      responses: {
        200: VERSIONS_UNPUBLISHED,
        400: PACKUMENT_INVALID,
        401: AUTH_REQUIRED,
        403: PUBLISH_FORBIDDEN,
        404: TARBALL_NOT_FOUND,
        409: REVISION_CONFLICT,
      },
    }),
  ),
  HttpApiEndpoint.delete('deletePackageTarball', '/:escapedPackageName/-/:tarballName/-rev/:rev', {
    params: { ...tarball, rev: Schema.String },
    success: MutationResponse,
    error: mutationErrors,
  }).annotateMerge(
    operationDocs({
      description: 'Delete the tarball of an unpublished version.',
      responses: {
        200: VERSIONS_UNPUBLISHED,
        400: PACKUMENT_INVALID,
        401: AUTH_REQUIRED,
        403: PUBLISH_FORBIDDEN,
        404: TARBALL_NOT_FOUND,
        409: REVISION_CONFLICT,
      },
    }),
  ),
  HttpApiEndpoint.delete(
    'deleteScopedPackageTarball',
    '/:escapedPackageName/-/:tarballScope/:tarballName/-rev/:rev',
    {
      params: { ...scopedTarball, rev: Schema.String },
      success: MutationResponse,
      error: mutationErrors,
    },
  ).annotateMerge(
    operationDocs({
      description:
        'Delete the tarball of an unpublished version, using the scoped attachment path.',
      responses: {
        200: VERSIONS_UNPUBLISHED,
        400: PACKUMENT_INVALID,
        401: AUTH_REQUIRED,
        403: PUBLISH_FORBIDDEN,
        404: TARBALL_NOT_FOUND,
        409: REVISION_CONFLICT,
      },
    }),
  ),
  HttpApiEndpoint.get('getPackageVisibility', '/-/package/:escapedPackageName/visibility', {
    params: name,
    success: PackageVisibilityResponse,
    error: registryErrors(401),
  }).annotateMerge(
    operationDocs({
      description: 'Get the visibility of a package.',
      responses: {
        200: 'Package visibility by package name.',
        // Every denial is a 401 (`handlePackageVisibility`), so the lookup never reveals whether a
        // package exists.
        401: UNAUTHORIZED_PRIVATE,
      },
    }),
  ),
  HttpApiEndpoint.get('listDistTags', '/-/package/:escapedPackageName/dist-tags', {
    params: name,
    success: DistTagsResponse,
    error: registryErrors(401, 403, 404),
  }).annotateMerge(
    operationDocs({
      description: 'List the dist-tags of a package.',
      responses: {
        200: 'Dist-tag to version map.',
        401: UNAUTHORIZED_PRIVATE,
        403: FORBIDDEN_PRIVATE,
        404: PACKAGE_NOT_FOUND,
      },
    }),
  ),
  HttpApiEndpoint.put('setDistTag', '/-/package/:escapedPackageName/dist-tags/:tag', {
    params: tag,
    payload: Schema.String,
    success: MutationResponse,
    error: registryErrors(400, 401, 403, 404, 408, 409, 413),
  }).annotateMerge(
    operationDocs({
      description:
        'Point a dist-tag at an existing package version. ' +
        'The body is the version as a JSON string.',
      responses: {
        200: DIST_TAG_UPDATED,
        400: DIST_TAG_INVALID,
        401: AUTH_REQUIRED,
        403: PUBLISH_FORBIDDEN,
        404: TAG_TARGET_NOT_FOUND,
        408: BODY_TIMED_OUT,
        409: DIST_TAG_CONFLICT,
        413: BODY_TOO_LARGE,
      },
    }),
  ),
  HttpApiEndpoint.delete('deleteDistTag', '/-/package/:escapedPackageName/dist-tags/:tag', {
    params: tag,
    success: MutationResponse,
    error: registryErrors(400, 401, 403, 404, 409),
  }).annotateMerge(
    operationDocs({
      description: 'Remove a dist-tag. The latest tag cannot be removed.',
      responses: {
        200: DIST_TAG_UPDATED,
        400: DIST_TAG_INVALID,
        401: AUTH_REQUIRED,
        403: PUBLISH_FORBIDDEN,
        404: TAG_TARGET_NOT_FOUND,
        409: DIST_TAG_CONFLICT,
      },
    }),
  ),
  HttpApiEndpoint.post('setPackageAccess', '/-/package/:escapedPackageName/access', {
    params: name,
    payload: PackageAccessBody,
    // The handler answers 200 with an empty body (the npm CLI ignores it); do not promise JSON.
    success: HttpApiSchema.Empty(200),
    error: registryErrors(400, 401, 403, 404, 408, 413),
  }).annotateMerge(
    operationDocs({
      description: 'Set package access visibility.',
      responses: {
        200: 'Package access was updated.',
        400: 'Package access request is invalid.',
        401: AUTH_REQUIRED,
        403: 'The bearer token cannot update package access.',
        404: PACKAGE_NOT_FOUND,
        408: BODY_TIMED_OUT,
        413: BODY_TOO_LARGE,
      },
      requestBody: 'Package access visibility mutation.',
    }),
  ),
);

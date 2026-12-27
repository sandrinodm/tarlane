import { imageManifestMediaTypes } from '@tarlane/oci';

import {
  binaryBody,
  binaryResponse,
  emptyResponse,
  errorResponse,
  headerParameter,
  jsonResponse,
  manifestContent,
  manifestResponse,
  operation,
  paginationNumber,
  parameterRef,
  queryParameter,
} from './builders.ts';
import { commitUploadOperation } from './commit-upload.ts';

/**
 * Tag grouping the blob operations in the document.
 */
const BLOBS_TAG = 'Docker Blobs';

/**
 * Tag grouping the upload operations in the document.
 */
const UPLOADS_TAG = 'Docker Uploads';

/**
 * Tag grouping the manifest operations in the document.
 */
const MANIFESTS_TAG = 'Docker Manifests';

/**
 * Description of a 404 for a blob that the registry or repository does not hold.
 */
const BLOB_NOT_FOUND = 'Blob not found.';

/**
 * Description of a 404 for an upload id that names no session.
 */
const UPLOAD_SESSION_NOT_FOUND = 'Upload session not found.';

/**
 * Description of a 405 returned while deletes are switched off.
 */
const DELETE_DISABLED = 'Delete support is disabled.';

/**
 * Description of a 413 for an upload larger than the configured limit.
 */
const UPLOAD_TOO_LARGE = 'The upload exceeds the configured maximum size.';

/**
 * Description of a 400 for a malformed `n` or `last` pagination parameter.
 */
const PAGINATION_INVALID = 'Pagination input is invalid.';

/**
 * Description of a 204 that reports how far an upload has been received.
 */
const UPLOAD_IN_PROGRESS = 'Upload in progress; the Range header reports received bytes.';

/**
 * Media type of an OCI image index, which is also how referrers are listed.
 */
const OCI_INDEX = 'application/vnd.oci.image.index.v1+json';

/**
 * Description of a 401 from the catalog.
 */
const CATALOG_UNAUTHORIZED = 'Catalog access requires authentication.';

/**
 * Description of a 403 from the catalog.
 */
const CATALOG_DENIED = 'Only administrator-owned credentials with the catalog grant may list it.';

/**
 * The catalog path, `GET` and `HEAD /v2/_catalog`.
 */
export function catalogPath() {
  return {
    '/v2/_catalog': {
      get: operation({
        operationId: 'listDockerCatalog',
        tag: 'Docker Catalog',
        summary: 'List Docker repositories.',
        responses: {
          200: jsonResponse('Repository catalog response; a `Link` header continues the list.'),
          400: errorResponse(PAGINATION_INVALID),
          401: errorResponse(CATALOG_UNAUTHORIZED),
          403: errorResponse(CATALOG_DENIED),
        },
        parameters: [
          paginationNumber(),
          queryParameter('last', 'Repository name after which to continue the list.'),
        ],
      }),
      head: operation({
        operationId: 'headDockerCatalog',
        tag: 'Docker Catalog',
        summary: 'Check access to the Docker repository list.',
        responses: {
          200: emptyResponse('The catalog may be listed.'),
          401: emptyResponse(CATALOG_UNAUTHORIZED),
          403: emptyResponse(CATALOG_DENIED),
        },
      }),
    },
  };
}

/**
 * The blob path, which serves GET, HEAD and DELETE.
 */
export function blobPaths() {
  return {
    '/v2/{name}/blobs/{digest}': {
      get: operation({
        operationId: 'getDockerBlob',
        tag: BLOBS_TAG,
        summary: 'Download a Docker blob, or a byte range of it.',
        responses: {
          200: binaryResponse('Blob bytes.'),
          206: binaryResponse(
            'Requested byte range of the blob; `Content-Range` states the range.',
          ),
          304: emptyResponse('The requested digest matches the cached representation.'),
          404: errorResponse(BLOB_NOT_FOUND),
          416: emptyResponse(
            'The requested range cannot be satisfied; `Content-Range` states the blob size.',
          ),
        },
        parameters: [
          headerParameter('If-None-Match', 'Revalidate the quoted digest ETag.'),
          headerParameter('Range', 'Byte range, such as `bytes=0-1023`.'),
          headerParameter('If-Range', 'Return the full blob unless this strong ETag matches.'),
        ],
      }),
      head: operation({
        operationId: 'headDockerBlob',
        parameters: [headerParameter('If-None-Match', 'Revalidate the quoted digest ETag.')],
        tag: BLOBS_TAG,
        summary: 'Check Docker blob availability.',
        responses: {
          200: emptyResponse('Blob exists.'),
          304: emptyResponse('The requested digest matches the cached representation.'),
          404: errorResponse(BLOB_NOT_FOUND),
        },
      }),
      delete: operation({
        operationId: 'deleteDockerBlob',
        tag: BLOBS_TAG,
        summary: 'Unlink a blob from a repository when deletes are enabled.',
        responses: {
          202: emptyResponse('Blob unlinked from the repository.'),
          404: errorResponse('Blob not found in the repository.'),
          405: errorResponse(DELETE_DISABLED),
        },
      }),
      parameters: [parameterRef('DockerRepositoryName'), parameterRef('DockerDigest')],
    },
  };
}

/**
 * The upload initiation path, `POST /v2/{name}/blobs/uploads/`.
 */
export function startUploadPath() {
  return {
    '/v2/{name}/blobs/uploads/': {
      post: operation({
        operationId: 'startDockerBlobUpload',
        tag: UPLOADS_TAG,
        summary:
          'Start a resumable upload, upload a whole blob in one request, ' +
          'or mount a blob from another repository.',
        responses: {
          201: emptyResponse(
            'Blob uploaded in a single request or mounted from another repository.',
          ),
          202: emptyResponse(
            'Upload session created. `OCI-Chunk-Min-Length` advertises the minimum size of each ' +
              'chunk except the last.',
          ),
          400: errorResponse(
            'Digest or digest algorithm is invalid, or the uploaded bytes do not match.',
          ),
          401: errorResponse('Push access is required.'),
          413: errorResponse(UPLOAD_TOO_LARGE),
          429: errorResponse(
            'The credential already has the maximum number of active upload sessions. Finish or ' +
              'cancel one before starting another.',
          ),
          503: errorResponse(
            'Writing the blob object hit its six-hour writer deadline twice (or storage cleanup ' +
              'retired the object first); nothing was stored. Retry after `Retry-After` seconds.',
          ),
        },
        parameters: [
          queryParameter('digest', 'Blob digest for a single-request upload of the request body.'),
          queryParameter(
            'digest-algorithm',
            'Digest algorithm for the upload: `sha256` or `sha512`.',
          ),
          queryParameter('mount', 'Digest of a blob to mount from another repository.'),
          queryParameter('from', 'Source repository for a cross-repository mount.'),
        ],
        requestBody: binaryBody('The whole blob, when `digest` is given.', false),
      }),
      parameters: [parameterRef('DockerRepositoryName')],
    },
  };
}

/**
 * The per-session upload path, `/v2/{name}/blobs/uploads/{uuid}`.
 */
export function uploadSessionPath() {
  return {
    '/v2/{name}/blobs/uploads/{uuid}': {
      get: operation({
        operationId: 'getDockerBlobUploadStatus',
        tag: UPLOADS_TAG,
        summary: 'Get the received byte range of an upload.',
        responses: {
          204: emptyResponse(UPLOAD_IN_PROGRESS),
          404: errorResponse(UPLOAD_SESSION_NOT_FOUND),
        },
      }),
      head: operation({
        operationId: 'headDockerBlobUploadStatus',
        tag: UPLOADS_TAG,
        summary: 'Check the received byte range of an upload.',
        responses: {
          204: emptyResponse(UPLOAD_IN_PROGRESS),
          404: errorResponse(UPLOAD_SESSION_NOT_FOUND),
        },
      }),
      patch: operation({
        operationId: 'patchDockerBlobUpload',
        tag: UPLOADS_TAG,
        summary: 'Append bytes to a Docker blob upload.',
        responses: {
          202: emptyResponse('Upload chunk accepted; `Range` reports the bytes received so far.'),
          400: errorResponse(
            'The body length does not match `Content-Range`, or the session holds too many chunks.',
          ),
          404: errorResponse(UPLOAD_SESSION_NOT_FOUND),
          413: errorResponse(UPLOAD_TOO_LARGE),
          416: errorResponse(
            'The chunk does not continue at the current offset (out of order, or another request ' +
              'won). `Range` and `Location` tell the client where to resume.',
          ),
        },
        parameters: [
          headerParameter('Content-Length', 'Length of the chunk in bytes.'),
          headerParameter(
            'Content-Range',
            'Byte range of the chunk, `<start>-<end>`; `<start>` must be the current offset.',
          ),
        ],
        requestBody: binaryBody('Chunk bytes.'),
      }),
      put: commitUploadOperation(UPLOADS_TAG, UPLOAD_TOO_LARGE),
      delete: operation({
        operationId: 'cancelDockerBlobUpload',
        tag: UPLOADS_TAG,
        summary: 'Cancel a Docker blob upload.',
        responses: {
          204: emptyResponse('Upload cancelled.'),
          404: errorResponse(UPLOAD_SESSION_NOT_FOUND),
        },
      }),
      parameters: [parameterRef('DockerRepositoryName'), parameterRef('DockerUploadUuid')],
    },
  };
}

/**
 * The manifest path, which serves GET, HEAD, PUT and DELETE.
 */
export function manifestPaths() {
  return {
    '/v2/{name}/manifests/{reference}': {
      get: operation({
        operationId: 'getDockerManifest',
        tag: MANIFESTS_TAG,
        summary: 'Fetch a Docker or OCI manifest.',
        responses: {
          200: manifestResponse('Manifest body, byte for byte as pushed.', imageManifestMediaTypes),
          304: emptyResponse('The requested digest matches the cached representation.'),
          404: errorResponse('Manifest not found, or the tag does not match the `Accept` header.'),
        },
        parameters: [
          headerParameter('If-None-Match', 'Revalidate the quoted digest ETag.'),
          headerParameter(
            'Accept',
            'Acceptable manifest media types; the most specific matching range decides.',
          ),
        ],
      }),
      head: operation({
        operationId: 'headDockerManifest',
        parameters: [
          headerParameter('If-None-Match', 'Revalidate the quoted digest ETag.'),
          headerParameter('Accept', 'Acceptable manifest media types when reading a tag.'),
        ],
        tag: MANIFESTS_TAG,
        summary: 'Check Docker or OCI manifest availability.',
        responses: {
          200: emptyResponse('Manifest exists.'),
          304: emptyResponse('The requested digest matches the cached representation.'),
          404: emptyResponse('Manifest not found, or the tag does not match `Accept`.'),
        },
      }),
      put: operation({
        operationId: 'putDockerManifest',
        tag: MANIFESTS_TAG,
        summary: 'Store or retag a Docker or OCI manifest.',
        responses: {
          201: emptyResponse(
            'Manifest accepted; tags pushed with `tag` parameters are listed in OCI-Tag headers.',
          ),
          400: errorResponse(
            'Manifest or tag is invalid, or the manifest references missing blobs.',
          ),
          413: errorResponse('The manifest exceeds the configured maximum size.'),
          414: errorResponse('Too many tags were pushed in one request.'),
          503: errorResponse(
            'Writing the manifest object hit its ten-minute writer deadline (or storage cleanup ' +
              'retired the object first); nothing was stored. Retry after `Retry-After` seconds.',
          ),
        },
        parameters: [
          headerParameter(
            'Content-Type',
            'Manifest media type, such as `application/vnd.oci.image.manifest.v1+json`.',
          ),
          queryParameter('tag', 'Tags to point at the manifest when pushing by digest.', true),
        ],
        requestBody: {
          required: true,
          description: 'The manifest document, stored byte for byte.',
          content: manifestContent(imageManifestMediaTypes),
        },
      }),
      delete: operation({
        operationId: 'deleteDockerManifest',
        tag: MANIFESTS_TAG,
        summary: 'Delete a Docker manifest or tag when enabled.',
        responses: {
          202: emptyResponse('Manifest or tag deleted.'),
          404: errorResponse('Manifest or tag not found.'),
          405: errorResponse(DELETE_DISABLED),
          409: errorResponse(
            'A live index in the repository names this manifest; `detail` lists such indexes. ' +
              'Delete the index first.',
          ),
        },
      }),
      parameters: [parameterRef('DockerRepositoryName'), parameterRef('DockerManifestReference')],
    },
  };
}

/**
 * The referrers and tag list paths.
 */
export function referrerAndTagPaths() {
  return {
    '/v2/{name}/referrers/{digest}': {
      get: operation({
        operationId: 'listDockerReferrers',
        tag: 'Docker Referrers',
        summary: 'List OCI referrers for a subject digest.',
        responses: {
          200: manifestResponse(
            'OCI image index containing referrers; filtered responses set OCI-Filters-Applied.',
            [OCI_INDEX],
          ),
          400: errorResponse('The digest or pagination input is invalid.'),
        },
        parameters: [
          queryParameter('artifactType', 'Only return referrers with this artifact type.'),
          paginationNumber(),
          queryParameter('last', 'Opaque cursor from the `Link` header of the previous page.'),
        ],
      }),
      parameters: [parameterRef('DockerRepositoryName'), parameterRef('DockerDigest')],
    },
    '/v2/{name}/tags/list': {
      get: operation({
        operationId: 'listDockerTags',
        tag: 'Docker Tags',
        summary: 'List tags for a Docker repository in case-insensitive lexical order.',
        responses: {
          200: jsonResponse('Repository tag list; a `Link` header continues the list.'),
          400: errorResponse(PAGINATION_INVALID),
          404: errorResponse('Repository not found.'),
        },
        parameters: [
          paginationNumber(),
          queryParameter('last', 'Tag after which to continue the list.'),
        ],
      }),
      parameters: [parameterRef('DockerRepositoryName')],
    },
  };
}

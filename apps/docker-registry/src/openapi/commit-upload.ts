import type { OpenApiOperation } from './builders.ts';

import {
  binaryBody,
  emptyResponse,
  errorResponse,
  headerParameter,
  operation,
  queryParameter,
} from './builders.ts';

/**
 * The PUT operation that commits a resumable blob upload.
 */
export function commitUploadOperation(tag: string, tooLarge: string): OpenApiOperation {
  return operation({
    operationId: 'commitDockerBlobUpload',
    tag,
    summary: 'Commit a Docker blob upload by digest, optionally with a final chunk in the body.',
    responses: {
      201: emptyResponse(
        'Blob committed; `Docker-Content-Digest` and `Location` name the blob. Replaying a ' +
          'committed `PUT` answers the same while the repository still links the blob.',
      ),
      400: errorResponse('Digest is missing or invalid, or the uploaded bytes do not match it.'),
      404: errorResponse(
        'Upload session not found, or a replayed committed `PUT` whose blob the ' +
          'repository no longer links.',
      ),
      413: errorResponse(tooLarge),
      416: errorResponse(
        'The final chunk does not continue at the current offset, or a retry after `503` ' +
          'carries another digest or a nonempty body of another length; ' +
          'the session is unchanged.',
      ),
      503: errorResponse(
        'Writing the blob object hit its six-hour writer deadline twice (or storage cleanup ' +
          'retired the object first); nothing was published. The session keeps its chunks ' +
          'frozen with this digest: retry the same `PUT` (no body, or the same final chunk) ' +
          'after `Retry-After` seconds.',
      ),
    },
    parameters: [
      queryParameter(
        'digest',
        'Digest of the complete blob, `sha256:<hex>` or `sha512:<hex>`.',
        false,
        true,
      ),
      headerParameter(
        'Content-Length',
        'Length of the final chunk in bytes; `0` when there is none.',
      ),
      headerParameter('Content-Range', 'Byte range of the final chunk, `<start>-<end>`.'),
    ],
    requestBody: binaryBody('Final chunk bytes, if any.', false),
  });
}

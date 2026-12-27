import { Schema } from 'effect';
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from 'effect/http-api';

import { operationDocs } from '../../api/docs.ts';
import { registryErrors } from '../../api/errors.ts';
import { FileListResponse } from './contract.ts';

/**
 * Documented 401 answer shared by the file endpoints.
 */
const UNAUTHORIZED_DOC = 'A valid bearer token is required for private packages.';

/**
 * Documented 403 answer shared by the file endpoints.
 */
const FORBIDDEN_DOC = 'The bearer token cannot read this private package.';

/**
 * Documented 404 answer shared by the file endpoints.
 */
const NOT_FOUND_DOC = 'Not found.';

/**
 * Path parameters that select a version of a package.
 */
const version = {
  /**
   * Package name, scoped names with an encoded slash.
   */
  escapedPackageName: Schema.String,

  /**
   * Version or dist-tag.
   */
  versionOrTag: Schema.String,
};

/**
 * Package file browsing group.
 *
 * `getPackageFile` is routed on `files/:filePath/*` rather than `files/*`: the router registers a
 * trailing wildcard on its parent path too, which would collide with `listPackageFiles`. A wildcard
 * after a parameter still matches one file segment and anything nested below it; the handler reads
 * the file path from the request URL.
 */
export const FilesGroup = HttpApiGroup.make('files', { topLevel: true }).add(
  HttpApiEndpoint.get('listPackageFiles', '/:escapedPackageName/:versionOrTag/files', {
    params: version,
    success: FileListResponse,
    error: registryErrors(401, 403, 404),
  }).annotateMerge(
    operationDocs({
      description: 'List the files in a published version.',
      responses: {
        200: 'Files and directories in the version.',
        401: UNAUTHORIZED_DOC,
        403: FORBIDDEN_DOC,
        404: NOT_FOUND_DOC,
      },
    }),
  ),
  HttpApiEndpoint.get('getPackageFile', '/:escapedPackageName/:versionOrTag/files/:filePath/*', {
    params: { ...version, filePath: Schema.String },
    success: HttpApiSchema.StreamUint8Array({ contentType: 'application/octet-stream' }),
    error: registryErrors(401, 403, 404, 413),
  }).annotateMerge(
    operationDocs({
      description: 'Return one file from a published version.',
      responses: {
        200: 'File contents.',
        401: UNAUTHORIZED_DOC,
        403: FORBIDDEN_DOC,
        404: NOT_FOUND_DOC,
        413: 'The file is larger than 10 MiB.',
      },
    }),
  ),
);

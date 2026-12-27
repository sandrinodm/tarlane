import { IncomingRequest } from '@tarlane/workers';
import { Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';

import { RegistryApi } from '../../api/api.ts';
import { routingTarget } from '../../api/path.ts';
import { respond } from '../../api/respond.ts';
import { handleFile, handleListFiles } from './index.ts';

/**
 * Leading segments of a file request path before the file path: the empty segment before the first
 * slash, the package, the version and `files`.
 */
const FILE_PATH_PREFIX_SEGMENTS = 4;

/**
 * Handlers for the package files group.
 */
export const FilesHandlers = HttpApiBuilder.group(RegistryApi, 'files', (handlers) =>
  handlers
    .handle('listPackageFiles', ({ params }) =>
      respond(handleListFiles(params.escapedPackageName, params.versionOrTag)),
    )
    .handle('getPackageFile', ({ params }) =>
      respond(
        Effect.gen(function* () {
          // The file path is everything after `/<package>/<version>/files/`,
          // taken from the request path the way the route has always taken it.
          const request = yield* IncomingRequest;
          const path = routingTarget(request.url)
            .path.split('/')
            .slice(FILE_PATH_PREFIX_SEGMENTS)
            .join('/');
          return yield* handleFile(params.escapedPackageName, params.versionOrTag, path);
        }),
      ),
    ),
);

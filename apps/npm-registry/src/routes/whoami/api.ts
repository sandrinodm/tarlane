import { HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { operationDocs } from '../../api/docs.ts';
import { registryErrors } from '../../api/errors.ts';
import { WhoamiResponse } from './contract.ts';

/**
 * Npm whoami compatibility group.
 */
export const WhoamiGroup = HttpApiGroup.make('whoami', { topLevel: true }).add(
  HttpApiEndpoint.get('whoami', '/-/whoami', {
    success: WhoamiResponse,
    error: registryErrors(401),
  }).annotateMerge(
    operationDocs({
      description: 'Return the authenticated npm username.',
      responses: {
        200: 'Authenticated npm username.',
        401: 'A valid bearer token is required.',
      },
    }),
  ),
);

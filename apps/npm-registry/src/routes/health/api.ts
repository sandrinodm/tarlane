import { HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { operationDocs } from '../../api/docs.ts';
import { registryErrors } from '../../api/errors.ts';
import { PingResponse } from './contract.ts';

/**
 * Health check endpoint group.
 */
export const HealthGroup = HttpApiGroup.make('health', { topLevel: true }).add(
  HttpApiEndpoint.get('getPing', '/-/ping', {
    success: PingResponse,
    error: registryErrors(401),
  }).annotateMerge(
    operationDocs({
      description: 'Health check for npm ping compatibility.',
      responses: {
        200: 'The registry Worker is reachable.',
        401: 'A valid bearer token is required when the registry requires authentication.',
      },
    }),
  ),
);

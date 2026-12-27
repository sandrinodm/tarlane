import { HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { operationDocs } from '../../api/docs.ts';
import { registryErrors } from '../../api/errors.ts';
import { RegistryKeysResponse } from './contract.ts';

/**
 * Registry signing keys group.
 */
export const KeysGroup = HttpApiGroup.make('keys', { topLevel: true }).add(
  HttpApiEndpoint.get('getRegistryKeys', '/-/npm/v1/keys', {
    success: RegistryKeysResponse,
    error: registryErrors(401, 404),
  }).annotateMerge(
    operationDocs({
      description: 'Return the public keys that verify registry signatures.',
      responses: {
        200: 'Registry public signing keys.',
        401: 'A valid bearer token is required when the registry requires authentication.',
        404: 'Registry signing is not configured.',
      },
    }),
  ),
);

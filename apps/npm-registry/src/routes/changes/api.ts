import { Schema } from 'effect';
import { HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { operationDocs } from '../../api/docs.ts';
import { registryErrors } from '../../api/errors.ts';
import { AllPackagesResponse, ChangesResponse } from './contract.ts';

/**
 * The 401 description for registries that require a token to read.
 */
const AUTH_REQUIRED = 'A valid bearer token is required when the registry requires authentication.';

/**
 * The 200 description of the legacy package index endpoints.
 */
const PACKAGE_SUMMARIES = 'Package summaries keyed by name, plus `_updated`.';

/**
 * Change feed and legacy package index group.
 */
export const ChangesGroup = HttpApiGroup.make('changes', { topLevel: true }).add(
  HttpApiEndpoint.get('listChanges', '/_changes', {
    query: { since: Schema.optionalKey(Schema.String), limit: Schema.optionalKey(Schema.String) },
    success: ChangesResponse,
    error: registryErrors(400, 401),
  }).annotateMerge(
    operationDocs({
      description: 'CouchDB-style feed of package metadata changes after a sequence number.',
      responses: {
        200: '`{ results, last_seq }` for packages the caller can read.',
        400: 'Invalid `since` or `limit`.',
        401: AUTH_REQUIRED,
      },
    }),
  ),
  HttpApiEndpoint.get('listAllPackages', '/-/all', {
    success: AllPackagesResponse,
    error: registryErrors(401),
  }).annotateMerge(
    operationDocs({
      description: 'Legacy index of every readable package with its dist-tags.',
      responses: {
        200: PACKAGE_SUMMARIES,
        401: AUTH_REQUIRED,
      },
    }),
  ),
  HttpApiEndpoint.get('listAllPackagesSince', '/-/all/since', {
    query: { startkey: Schema.optionalKey(Schema.String) },
    success: AllPackagesResponse,
    error: registryErrors(400, 401),
  }).annotateMerge(
    operationDocs({
      description:
        'Legacy index of packages updated after `startkey` (milliseconds since the epoch).',
      responses: {
        200: PACKAGE_SUMMARIES,
        400: 'Invalid `startkey`.',
        401: AUTH_REQUIRED,
      },
    }),
  ),
);

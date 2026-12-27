import { Schema } from 'effect';
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from 'effect/http-api';

import { operationDocs } from '../../api/docs.ts';
import { registryErrors } from '../../api/errors.ts';
import { TrustedPublisherCreateBody, TrustedPublishersResponse } from './contract.ts';

/**
 * Response doc for a missing or invalid bearer token, shared by every trust operation.
 */
const UNAUTHORIZED_DOC = 'A valid bearer token is required.';

/**
 * Response doc for a token that may not publish the package, shared by every trust operation.
 */
const FORBIDDEN_DOC =
  'The bearer token cannot publish this package, or is a trusted publishing session.';

/**
 * Response doc for an unknown package or configuration, shared by every trust operation.
 */
const NOT_FOUND_DOC = 'Package or trusted publisher configuration not found.';

/**
 * Trusted publisher management group.
 */
export const TrustGroup = HttpApiGroup.make('trust', { topLevel: true }).add(
  HttpApiEndpoint.get('getTrustedPublishers', '/-/package/:escapedPackageName/trust', {
    params: { escapedPackageName: Schema.String },
    success: TrustedPublishersResponse,
    error: registryErrors(401, 403, 404),
  }).annotateMerge(
    operationDocs({
      description:
        'List the trusted publisher configurations of a package: workloads with a direct publish ' +
        'grant on it. Disabled workloads are included, without a marker, so they can be revoked; ' +
        'they cannot exchange tokens until they are enabled again. Ids are workload grant ids.',
      responses: {
        200: 'Trusted publisher configurations.',
        401: UNAUTHORIZED_DOC,
        403: FORBIDDEN_DOC,
        404: NOT_FOUND_DOC,
      },
    }),
  ),
  HttpApiEndpoint.post('configureTrustedPublisher', '/-/package/:escapedPackageName/trust', {
    params: { escapedPackageName: Schema.String },
    payload: TrustedPublisherCreateBody,
    success: TrustedPublishersResponse,
    error: registryErrors(400, 401, 403, 404, 408, 409, 413),
  }).annotateMerge(
    operationDocs({
      description:
        'Add trusted publisher configurations as direct publish grants. A workload with the same ' +
        'identity is reused; otherwise one is created after resolving the repository to ' +
        'immutable provider ids.',
      responses: {
        200: 'The created trusted publisher configurations.',
        400: 'A configuration is invalid or its repository cannot be resolved.',
        401: UNAUTHORIZED_DOC,
        403: FORBIDDEN_DOC,
        404: NOT_FOUND_DOC,
        408: 'Reading the request body timed out.',
        409:
          'The configuration already exists (`E_TRUST_EXISTS`), or a disabled workload has this ' +
          'identity (`E_TRUST_DISABLED`).',
        413: 'The request body exceeds the size limit.',
      },
    }),
  ),
  HttpApiEndpoint.delete(
    'deleteTrustedPublisher',
    '/-/package/:escapedPackageName/trust/:configId',
    {
      params: { escapedPackageName: Schema.String, configId: Schema.String },
      success: HttpApiSchema.NoContent,
      error: registryErrors(401, 403, 404),
    },
  ).annotateMerge(
    operationDocs({
      description:
        "Revoke one trusted publisher configuration: delete the workload's publish grant on the " +
        'package and revoke its live OIDC sessions.',
      responses: {
        204: 'The configuration was revoked.',
        401: UNAUTHORIZED_DOC,
        403: FORBIDDEN_DOC,
        404: NOT_FOUND_DOC,
      },
    }),
  ),
);

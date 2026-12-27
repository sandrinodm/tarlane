import { Schema } from 'effect';
import { HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { operationDocs } from '../../api/docs.ts';
import { registryErrors } from '../../api/errors.ts';
import { AttestationsResponse } from './contract.ts';

/**
 * The 200 description shared by both attestation endpoints.
 */
const ATTESTATIONS_FOUND = 'Attestations for the version.';

/**
 * The 401 description for a private package requested without a token.
 */
const PRIVATE_TOKEN_REQUIRED = 'A valid bearer token is required for private packages.';

/**
 * The 403 description for a token that cannot read the private package.
 */
const PRIVATE_FORBIDDEN = 'The bearer token cannot read this private package.';

/**
 * The 404 description for a version without attestations, or one that does not exist.
 */
const NO_ATTESTATIONS = 'Unknown version, or the version has no attestations.';

/**
 * Sigstore attestation group.
 */
export const AttestationsGroup = HttpApiGroup.make('attestations', { topLevel: true }).add(
  HttpApiEndpoint.get('getPackageAttestations', '/-/npm/v1/attestations/:spec', {
    params: { spec: Schema.String },
    success: AttestationsResponse,
    error: registryErrors(401, 403, 404),
  }).annotateMerge(
    operationDocs({
      description: 'Return the Sigstore provenance attestations published with a package version.',
      responses: {
        200: ATTESTATIONS_FOUND,
        401: PRIVATE_TOKEN_REQUIRED,
        403: PRIVATE_FORBIDDEN,
        404: NO_ATTESTATIONS,
      },
    }),
  ),
  HttpApiEndpoint.get('getScopedPackageAttestations', '/-/npm/v1/attestations/:scope/:spec', {
    params: { scope: Schema.String, spec: Schema.String },
    success: AttestationsResponse,
    error: registryErrors(401, 403, 404),
  }).annotateMerge(
    operationDocs({
      description: 'Return the attestations of a scoped package version, using the slash form.',
      responses: {
        200: ATTESTATIONS_FOUND,
        401: PRIVATE_TOKEN_REQUIRED,
        403: PRIVATE_FORBIDDEN,
        404: NO_ATTESTATIONS,
      },
    }),
  ),
);

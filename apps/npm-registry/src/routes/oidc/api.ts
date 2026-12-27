import { Schema } from 'effect';
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from 'effect/http-api';

import { operationDocs } from '../../api/docs.ts';
import { oidcMessageErrors } from '../../api/errors.ts';
import {
  OIDC_INSTALL_EXCHANGE_PATH,
  OidcExchangeSuccess,
  OidcInstallExchangeSuccess,
} from './contract.ts';

/**
 * Documented 500 answer shared by both exchange endpoints.
 */
const EXCHANGE_FAILED = 'OIDC token exchange failed internally.';

/**
 * OIDC trusted publishing token exchange group. These routes authenticate with the provider's OIDC
 * token, so the registry-wide auth gate lets them through.
 */
export const OidcGroup = HttpApiGroup.make('oidc', { topLevel: true }).add(
  HttpApiEndpoint.post('exchangeOidcToken', '/-/npm/v1/oidc/token/exchange/package/:package_name', {
    params: { package_name: Schema.String },
    success: OidcExchangeSuccess.pipe(HttpApiSchema.status(201)),
    error: oidcMessageErrors(400, 401, 404, 500),
  }).annotateMerge(
    operationDocs({
      description:
        'Exchange a CI OIDC id_token for a package-scoped npm publish token. ' +
        'The token must match an enabled workload with a publish grant on the package ' +
        'or its organization.',
      responses: {
        201: 'OIDC token exchanged for a short-lived npm token.',
        400: 'OIDC token exchange request is invalid.',
        401:
          'The bearer OIDC id_token is missing, could not be verified, ' +
          'matches no workload with a publish grant on the package, ' +
          'or targets a package that does not exist. ' +
          'Unknown packages deliberately get the same 401 so callers cannot probe for ' +
          'package existence.',
        404: 'The package name in the path is not a valid npm package name.',
        500: EXCHANGE_FAILED,
      },
    }),
  ),
  HttpApiEndpoint.post('exchangeOidcInstallToken', OIDC_INSTALL_EXCHANGE_PATH, {
    success: OidcInstallExchangeSuccess.pipe(HttpApiSchema.status(201)),
    error: oidcMessageErrors(401, 500),
  }).annotateMerge(
    operationDocs({
      description:
        'Exchange a CI or Vercel OIDC id_token for a short-lived read-only npm token ' +
        'covering every package and organization granted to the matching workloads. ' +
        'Send the id_token as a bearer token and no body.',
      responses: {
        201: 'OIDC token exchanged for a short-lived read-only npm token.',
        401:
          'The bearer OIDC id_token is missing, could not be verified, was already exchanged, ' +
          'matches no enabled workload, or its workloads have no grants. ' +
          'Every failure returns the same message. The reason is in the Worker logs when the ' +
          'id_token could not be verified, and in the audit log for every later failure.',
        500: EXCHANGE_FAILED,
      },
    }),
  ),
);

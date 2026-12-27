import { Schema } from 'effect';
import { HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { operationDocs } from '../../api/docs.ts';
import { registryErrors } from '../../api/errors.ts';
import { ProfileResponse, TokenListResponse } from './contract.ts';

/**
 * The 401 description for every endpoint that needs a bearer token.
 */
const BEARER_TOKEN_REQUIRED = 'A valid bearer token is required.';

/**
 * The 501 description for endpoints that the Tarlane dashboard serves instead of the registry.
 */
const MANAGED_IN_DASHBOARD = 'Tokens and profiles are managed in the Tarlane dashboard.';

/**
 * Token and profile group. Creating, revoking and editing happen in the dashboard.
 */
export const AccountsGroup = HttpApiGroup.make('accounts', { topLevel: true }).add(
  HttpApiEndpoint.get('listTokens', '/-/npm/v1/tokens', {
    query: { page: Schema.optionalKey(Schema.String), perPage: Schema.optionalKey(Schema.String) },
    success: TokenListResponse,
    error: registryErrors(401),
  }).annotateMerge(
    operationDocs({
      description:
        'List redacted tokens: admin tokens see all of their owner tokens, ' +
        'other tokens see only themselves.',
      responses: {
        200: 'Redacted token list.',
        401: BEARER_TOKEN_REQUIRED,
      },
    }),
  ),
  HttpApiEndpoint.post('createToken', '/-/npm/v1/tokens', {
    error: registryErrors(401, 501),
  }).annotateMerge(
    operationDocs({
      description: 'Token creation is managed in the dashboard.',
      responses: {
        401: BEARER_TOKEN_REQUIRED,
        501: MANAGED_IN_DASHBOARD,
      },
      omit: [204],
    }),
  ),
  HttpApiEndpoint.delete('deleteToken', '/-/npm/v1/tokens/token/:token', {
    params: { token: Schema.String },
    error: registryErrors(401, 501),
  }).annotateMerge(
    operationDocs({
      description: 'Token revocation is managed in the dashboard.',
      responses: {
        401: BEARER_TOKEN_REQUIRED,
        501: MANAGED_IN_DASHBOARD,
      },
      omit: [204],
    }),
  ),
  HttpApiEndpoint.get('getProfile', '/-/npm/v1/user', {
    success: ProfileResponse,
    error: registryErrors(401),
  }).annotateMerge(
    operationDocs({
      description: 'Return the token profile; only admin tokens include the owner email and name.',
      responses: {
        200: 'Profile of the authenticated user.',
        401: BEARER_TOKEN_REQUIRED,
      },
    }),
  ),
  HttpApiEndpoint.get('getCouchUser', '/-/user/:couchUser', {
    params: { couchUser: Schema.String },
    error: registryErrors(401, 404),
  }).annotateMerge(
    operationDocs({
      description:
        'CouchDB user lookup used by `npm owner add`; owners are managed in the dashboard.',
      responses: {
        401: BEARER_TOKEN_REQUIRED,
        404: 'Users are not exposed; package access is managed in the dashboard.',
      },
      omit: [204],
    }),
  ),
  HttpApiEndpoint.post('updateProfile', '/-/npm/v1/user', {
    error: registryErrors(401, 501),
  }).annotateMerge(
    operationDocs({
      description: 'Profile changes are managed in the dashboard.',
      responses: {
        401: BEARER_TOKEN_REQUIRED,
        501: MANAGED_IN_DASHBOARD,
      },
      omit: [204],
    }),
  ),
);

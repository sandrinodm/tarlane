import { Schema } from 'effect';
import { HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { operationDocs } from '../../api/docs.ts';
import { registryErrors } from '../../api/errors.ts';
import { Hook, HookBody, HookListResponse, HookUpdateBody } from './contract.ts';

/**
 * Documented 400 answer for a hook body that fails validation.
 */
const INVALID_HOOK = 'Invalid hook.';

/**
 * Documented 401 answer shared by every hook endpoint.
 */
const AUTH_REQUIRED = 'A valid bearer token is required.';

/**
 * Documented 403 answer shared by every hook endpoint.
 */
const HOOKS_FORBIDDEN = 'The token cannot manage hooks.';

/**
 * Documented 404 answer for a hook id the caller does not own.
 */
const HOOK_NOT_FOUND = 'Hook not found.';

/**
 * Documented 408 answer for a hook body that arrives too slowly.
 */
const BODY_TIMED_OUT = 'Reading the request body timed out.';

/**
 * Documented 413 answer for a hook body over the size limit.
 */
const BODY_TOO_LARGE = 'The request body exceeds the size limit.';

/**
 * Webhook management group.
 */
export const HooksGroup = HttpApiGroup.make('hooks', { topLevel: true }).add(
  HttpApiEndpoint.post('createHook', '/-/npm/v1/hooks/hook', {
    payload: HookBody,
    success: Hook,
    error: registryErrors(400, 401, 403, 404, 408, 413),
  }).annotateMerge(
    operationDocs({
      description: 'Register a webhook for a package or scope.',
      responses: {
        200: 'The created hook.',
        400: INVALID_HOOK,
        401: AUTH_REQUIRED,
        403: HOOKS_FORBIDDEN,
        404: 'The package or scope does not exist, or the token cannot read it.',
        408: BODY_TIMED_OUT,
        413: BODY_TOO_LARGE,
      },
    }),
  ),
  HttpApiEndpoint.get('listHooks', '/-/npm/v1/hooks', {
    query: {
      limit: Schema.optionalKey(Schema.String),
      offset: Schema.optionalKey(Schema.String),
      package: Schema.optionalKey(Schema.String),
    },
    success: HookListResponse,
    error: registryErrors(401, 403),
  }).annotateMerge(
    operationDocs({
      description: "List the caller's hooks.",
      responses: {
        200: '`{ objects, total, urls }`.',
        401: AUTH_REQUIRED,
        403: HOOKS_FORBIDDEN,
      },
    }),
  ),
  HttpApiEndpoint.get('getHook', '/-/npm/v1/hooks/hook/:id', {
    params: { id: Schema.String },
    success: Hook,
    error: registryErrors(401, 403, 404),
  }).annotateMerge(
    operationDocs({
      description: 'Return one hook.',
      responses: {
        200: 'The hook.',
        401: AUTH_REQUIRED,
        403: HOOKS_FORBIDDEN,
        404: HOOK_NOT_FOUND,
      },
    }),
  ),
  HttpApiEndpoint.put('updateHook', '/-/npm/v1/hooks/hook/:id', {
    params: { id: Schema.String },
    payload: HookUpdateBody,
    success: Hook,
    error: registryErrors(400, 401, 403, 404, 408, 413),
  }).annotateMerge(
    operationDocs({
      description: "Change a hook's endpoint and secret.",
      responses: {
        200: 'The updated hook.',
        400: INVALID_HOOK,
        401: AUTH_REQUIRED,
        403: HOOKS_FORBIDDEN,
        404: HOOK_NOT_FOUND,
        408: BODY_TIMED_OUT,
        413: BODY_TOO_LARGE,
      },
    }),
  ),
  HttpApiEndpoint.delete('deleteHook', '/-/npm/v1/hooks/hook/:id', {
    params: { id: Schema.String },
    success: Hook,
    error: registryErrors(401, 403, 404),
  }).annotateMerge(
    operationDocs({
      description: 'Remove a hook.',
      responses: {
        200: 'The removed hook.',
        401: AUTH_REQUIRED,
        403: HOOKS_FORBIDDEN,
        404: HOOK_NOT_FOUND,
      },
    }),
  ),
);

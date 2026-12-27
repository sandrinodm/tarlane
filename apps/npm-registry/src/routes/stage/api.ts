import { Schema } from 'effect';
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from 'effect/http-api';

import { operationDocs } from '../../api/docs.ts';
import { registryErrors } from '../../api/errors.ts';
import { PublishDocument } from '../packages/contract.ts';
import {
  StageApprovedResponse,
  StageCreatedResponse,
  StagedListResponse,
  StagedVersionResponse,
  VersionStatusResponse,
} from './contract.ts';

/**
 * Documented 401 answer shared by the stage endpoints.
 */
const AUTH_REQUIRED = 'A valid bearer token is required.';

/**
 * Documented 404 answer shared by the stage endpoints.
 */
const STAGE_NOT_FOUND = 'Staged version not found, or the token cannot publish its package.';

/**
 * Path parameter that names a staged version.
 */
const stageId = {
  /**
   * Id returned when the version was staged.
   */
  stageId: Schema.String,
};

/**
 * Staged publish group: stage a version, then approve it to publish.
 */
export const StageGroup = HttpApiGroup.make('stage', { topLevel: true }).add(
  HttpApiEndpoint.post('stagePackageVersion', '/-/stage/package/:escapedPackageName', {
    params: { escapedPackageName: Schema.String },
    payload: PublishDocument,
    success: StageCreatedResponse.pipe(HttpApiSchema.status(201)),
    error: registryErrors(400, 401, 403, 404, 408, 409, 413),
  }).annotateMerge(
    operationDocs({
      description:
        'Stage a package version for maintainer approval. The body is a normal publish document.',
      responses: {
        201: 'The version was staged; the response carries its stageId.',
        400: 'The publish document is invalid.',
        401: AUTH_REQUIRED,
        403: 'The bearer token cannot publish this package.',
        404: 'The package name is not valid, or the token cannot see the package.',
        408: 'Reading the request body timed out.',
        409: 'The version is already published or staged.',
        413: 'The request body exceeds the size limit.',
      },
    }),
  ),
  HttpApiEndpoint.get('getStageItems', '/-/stage', {
    query: {
      package: Schema.optionalKey(Schema.String),
      page: Schema.optionalKey(Schema.String),
      perPage: Schema.optionalKey(Schema.String),
    },
    success: StagedListResponse,
    error: registryErrors(401),
  }).annotateMerge(
    operationDocs({
      description:
        'List staged versions the token can publish, newest first. ' +
        'Supports package, page, and perPage.',
      responses: {
        200: 'A page of staged versions.',
        401: AUTH_REQUIRED,
      },
    }),
  ),
  HttpApiEndpoint.get('getStagePackageVersion', '/-/stage/:stageId', {
    params: stageId,
    success: StagedVersionResponse,
    error: registryErrors(401, 404),
  }).annotateMerge(
    operationDocs({
      description: 'Get one staged version.',
      responses: {
        200: 'The staged version.',
        401: AUTH_REQUIRED,
        404: STAGE_NOT_FOUND,
      },
    }),
  ),
  HttpApiEndpoint.delete('deleteStagePackageVersion', '/-/stage/:stageId', {
    params: stageId,
    success: HttpApiSchema.NoContent,
    error: registryErrors(401, 403, 404),
  }).annotateMerge(
    operationDocs({
      description: 'Discard a staged version without publishing it.',
      responses: {
        204: 'The staged version was discarded.',
        401: AUTH_REQUIRED,
        403: 'Trusted publishing sessions cannot discard staged versions.',
        404: STAGE_NOT_FOUND,
      },
    }),
  ),
  HttpApiEndpoint.post('approveStagePackageVersion', '/-/stage/:stageId/approve', {
    params: stageId,
    success: StageApprovedResponse.pipe(HttpApiSchema.status(201)),
    error: registryErrors(401, 403, 404, 409),
  }).annotateMerge(
    operationDocs({
      description: 'Approve a staged version and publish it.',
      responses: {
        201: 'The version was published.',
        401: AUTH_REQUIRED,
        403: 'Trusted publishing sessions cannot approve staged versions.',
        404: STAGE_NOT_FOUND,
        409: 'The version was published some other way while it was staged.',
      },
    }),
  ),
  HttpApiEndpoint.get('getStagePackageTarball', '/-/stage/:stageId/tarball', {
    params: stageId,
    success: HttpApiSchema.StreamUint8Array({ contentType: 'application/octet-stream' }),
    error: registryErrors(401, 404),
  }).annotateMerge(
    operationDocs({
      description: 'Download the tarball of a staged version.',
      responses: {
        200: 'The staged tarball.',
        401: AUTH_REQUIRED,
        404: STAGE_NOT_FOUND,
      },
    }),
  ),
  HttpApiEndpoint.get(
    'getPackageVersionStatus',
    '/-/package/:escapedPackageName/version/:version/status',
    {
      params: { escapedPackageName: Schema.String, version: Schema.String },
      success: VersionStatusResponse,
      error: registryErrors(401, 404),
    },
  ).annotateMerge(
    operationDocs({
      description: 'Get whether a version is published, being published, staged, or deleted.',
      responses: {
        200: 'The version status.',
        401: AUTH_REQUIRED,
        404: 'Version not found, or the token cannot publish the package.',
      },
    }),
  ),
);

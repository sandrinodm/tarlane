import { Schema } from 'effect';
import { HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { operationDocs } from '../../api/docs.ts';
import { registryErrors } from '../../api/errors.ts';
import {
  DownloadsBulkResponse,
  DownloadsPointResponse,
  DownloadsRangeResponse,
} from './contract.ts';

/**
 * Statuses the package download endpoints answer with besides success.
 */
const errors = registryErrors(400, 401, 403, 404, 501);

/**
 * Statuses of the registry-wide endpoints, which refuse every request before any package is read.
 */
const aggregateErrors = registryErrors(400, 401, 404, 501);

/**
 * A point query answers for one package or, for a comma-separated list, a map.
 */
const point = Schema.Union([DownloadsPointResponse, DownloadsBulkResponse]);

/**
 * A range query answers for one package or, for a comma-separated list, a map.
 */
const range = Schema.Union([DownloadsRangeResponse, DownloadsBulkResponse]);

/**
 * The 200 description of the point and range endpoints.
 */
const COUNTS_FOUND = 'Download counts for the package and period.';

/**
 * The 400 description shared by every download endpoint.
 */
const INVALID_DOWNLOAD_REQUEST =
  'The period is invalid, a bulk request names more than 128 packages or a scoped package, ' +
  'or no package was named (registry-wide totals are not served).';

/**
 * The 401 description for a package that needs a bearer token.
 */
const PRIVATE_TOKEN_REQUIRED = 'A valid bearer token is required for private packages.';

/**
 * The 401 description for the registry-wide endpoints when authentication is required.
 */
const AUTH_REQUIRED = 'A valid bearer token is required when the registry requires authentication.';

/**
 * The 403 description for a token that cannot read the private package.
 */
const PRIVATE_FORBIDDEN = 'The bearer token cannot read this private package.';

/**
 * The 404 description for an unknown package.
 */
const PACKAGE_NOT_FOUND = 'Package not found.';

/**
 * The 501 description when the download statistics source is not configured.
 */
const STATS_NOT_CONFIGURED = 'Download statistics are not configured.';

/**
 * The description of the registry-wide endpoints, which never serve totals.
 */
const REGISTRY_WIDE_UNSERVED = 'Registry-wide download totals are not served; always answers 400.';

/**
 * Download statistics group (npm's `/downloads` API).
 */
export const DownloadsGroup = HttpApiGroup.make('downloads', { topLevel: true }).add(
  HttpApiEndpoint.get('getAggregateDownloadsPoint', '/downloads/point/:period', {
    params: { period: Schema.String },
    error: aggregateErrors,
  }).annotateMerge(
    operationDocs({
      description: REGISTRY_WIDE_UNSERVED,
      responses: {
        400: INVALID_DOWNLOAD_REQUEST,
        401: AUTH_REQUIRED,
        404: PACKAGE_NOT_FOUND,
        501: STATS_NOT_CONFIGURED,
      },
      omit: [204],
    }),
  ),
  HttpApiEndpoint.get('getAggregateDownloadsRange', '/downloads/range/:period', {
    params: { period: Schema.String },
    error: aggregateErrors,
  }).annotateMerge(
    operationDocs({
      description: REGISTRY_WIDE_UNSERVED,
      responses: {
        400: INVALID_DOWNLOAD_REQUEST,
        401: AUTH_REQUIRED,
        404: PACKAGE_NOT_FOUND,
        501: STATS_NOT_CONFIGURED,
      },
      omit: [204],
    }),
  ),
  HttpApiEndpoint.get('getDownloadsPoint', '/downloads/point/:period/:packageName', {
    params: { period: Schema.String, packageName: Schema.String },
    success: point,
    error: errors,
  }).annotateMerge(
    operationDocs({
      description: 'Total downloads of a package over a period.',
      responses: {
        200: COUNTS_FOUND,
        400: INVALID_DOWNLOAD_REQUEST,
        401: PRIVATE_TOKEN_REQUIRED,
        403: PRIVATE_FORBIDDEN,
        404: PACKAGE_NOT_FOUND,
        501: STATS_NOT_CONFIGURED,
      },
    }),
  ),
  HttpApiEndpoint.get('getScopedDownloadsPoint', '/downloads/point/:period/:scope/:packageName', {
    params: { period: Schema.String, scope: Schema.String, packageName: Schema.String },
    success: point,
    error: errors,
  }).annotateMerge(
    operationDocs({
      description: 'Total downloads of a scoped package over a period.',
      responses: {
        200: COUNTS_FOUND,
        400: INVALID_DOWNLOAD_REQUEST,
        401: PRIVATE_TOKEN_REQUIRED,
        403: PRIVATE_FORBIDDEN,
        404: PACKAGE_NOT_FOUND,
        501: STATS_NOT_CONFIGURED,
      },
    }),
  ),
  HttpApiEndpoint.get('getDownloadsRange', '/downloads/range/:period/:packageName', {
    params: { period: Schema.String, packageName: Schema.String },
    success: range,
    error: errors,
  }).annotateMerge(
    operationDocs({
      description: 'Daily downloads of a package over a period.',
      responses: {
        200: COUNTS_FOUND,
        400: INVALID_DOWNLOAD_REQUEST,
        401: PRIVATE_TOKEN_REQUIRED,
        403: PRIVATE_FORBIDDEN,
        404: PACKAGE_NOT_FOUND,
        501: STATS_NOT_CONFIGURED,
      },
    }),
  ),
  HttpApiEndpoint.get('getScopedDownloadsRange', '/downloads/range/:period/:scope/:packageName', {
    params: { period: Schema.String, scope: Schema.String, packageName: Schema.String },
    success: range,
    error: errors,
  }).annotateMerge(
    operationDocs({
      description: 'Daily downloads of a scoped package over a period.',
      responses: {
        200: COUNTS_FOUND,
        400: INVALID_DOWNLOAD_REQUEST,
        401: PRIVATE_TOKEN_REQUIRED,
        403: PRIVATE_FORBIDDEN,
        404: PACKAGE_NOT_FOUND,
        501: STATS_NOT_CONFIGURED,
      },
    }),
  ),
);

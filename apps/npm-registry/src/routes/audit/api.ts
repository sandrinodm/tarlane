import { HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { operationDocs } from '../../api/docs.ts';
import { registryErrors } from '../../api/errors.ts';
import { AuditRequest, BulkAdvisoriesResponse, QuickAuditResponse } from './contract.ts';

/**
 * The 401 description for every audit endpoint.
 */
const BEARER_TOKEN_REQUIRED = 'A valid bearer token is required.';

/**
 * The 501 description: the registry has no advisory data of its own.
 */
const NOT_IMPLEMENTED = 'npm audit advisory intelligence is not implemented.';

/**
 * The bulk advisory request body description: what the registry checks before forwarding a lookup.
 */
const BULK_PAYLOAD =
  'Map of package names to arrays of installed versions, optionally gzip-compressed. With a ' +
  'passthrough upstream it is validated (at most 2,000 packages, 500 scopes, 5,000 versions, 200 ' +
  'versions per package and 1 MiB after decompression) and only the names of public packages are ' +
  'forwarded.';

/**
 * The quick audit request body description: the payload is ignored.
 */
const PAYLOAD_NOT_INTERPRETED =
  'npm audit payload accepted for compatibility but not interpreted by this registry.';

/**
 * Npm audit compatibility group.
 */
export const AuditGroup = HttpApiGroup.make('audit', { topLevel: true }).add(
  HttpApiEndpoint.post('postNpmV1SecurityAdvisoriesBulk', '/-/npm/v1/security/advisories/bulk', {
    payload: AuditRequest,
    success: BulkAdvisoriesResponse,
    error: registryErrors(400, 401, 403, 413, 501, 502),
  }).annotateMerge(
    operationDocs({
      description:
        'Forward npm bulk advisory lookups for public packages to the passthrough upstream, ' +
        'or return not implemented.',
      responses: {
        200: 'Advisories reported by the passthrough upstream for public packages.',
        400: 'The payload is malformed or exceeds a package, scope or version limit.',
        401: BEARER_TOKEN_REQUIRED,
        403: 'The token cannot read packages.',
        413: 'The request body exceeds the size limit.',
        501: NOT_IMPLEMENTED,
        502: 'The passthrough upstream advisory request failed.',
      },
      requestBody: BULK_PAYLOAD,
    }),
  ),
  HttpApiEndpoint.post('postNpmV1SecurityAuditsQuick', '/-/npm/v1/security/audits/quick', {
    payload: AuditRequest,
    success: QuickAuditResponse,
    error: registryErrors(401, 501),
  }).annotateMerge(
    operationDocs({
      description: 'Return a not-implemented npm quick audit response with no-store caching.',
      responses: {
        401: BEARER_TOKEN_REQUIRED,
        501: NOT_IMPLEMENTED,
      },
      omit: [200],
      requestBody: PAYLOAD_NOT_INTERPRETED,
    }),
  ),
);

import { Schema } from 'effect';
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from 'effect/http-api';

import { operationDocs } from '../../api/docs.ts';
import { registryErrors } from '../../api/errors.ts';
import { SearchError, SearchResponse } from './contract.ts';

/**
 * Package search group.
 */
export const SearchGroup = HttpApiGroup.make('search', { topLevel: true }).add(
  HttpApiEndpoint.get('getV1Search', '/-/v1/search', {
    // Plain strings: the handler validates them and answers npm-shaped 400s. The accepted
    // ranges are documented through `operationDocs` below.
    query: {
      text: Schema.optionalKey(Schema.String),
      size: Schema.optionalKey(Schema.String),
      from: Schema.optionalKey(Schema.String),
    },
    success: SearchResponse,
    error: [SearchError.pipe(HttpApiSchema.status(400)), ...registryErrors(401)],
  }).annotateMerge(
    operationDocs({
      description:
        'Search public packages and include readable private packages when a bearer token ' +
        'is valid.',
      responses: {
        200: 'Public search results plus private results readable by the bearer token.',
        400: 'Search query parameters are invalid.',
        401: 'A valid bearer token is required when the registry requires authentication.',
      },
      parameters: {
        'query:text': {
          description:
            'Search text supplied by npm clients. Without words or qualifiers there are no results.',
          schema: { type: 'string', default: '' },
        },
        'query:size': {
          description: 'Maximum number of visible search results to return.',
          schema: { type: 'integer', minimum: 1, maximum: 250, default: 20 },
        },
        'query:from': {
          description: 'Zero-based offset used to page through visible search results.',
          schema: { type: 'integer', minimum: 0, maximum: 1000, default: 0 },
        },
      },
    }),
  ),
);

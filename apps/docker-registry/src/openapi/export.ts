import { emptyResponse, errorResponse, queryParameter } from './builders.ts';
import { createOpenApiDocumentation } from './index.ts';
import {
  blobPaths,
  catalogPath,
  manifestPaths,
  referrerAndTagPaths,
  startUploadPath,
  uploadSessionPath,
} from './paths.ts';

/**
 * Default public URL used when exporting OpenAPI outside a Worker request.
 */
const defaultOpenApiServerUrl = 'https://docker.tarlane.example.com';

/**
 * Description of a successful token response, shared by both token operations.
 */
const TOKEN_RESPONSE_DESCRIPTION = 'Docker bearer token response.';

/**
 * Description of a 401 from the token endpoint, shared by both token operations.
 */
const BASIC_CREDENTIALS_REQUIRED = 'Valid Basic credentials are required.';

/**
 * Description of a 401 from the version check.
 */
const VERSION_CHALLENGE =
  'Authentication is required; `WWW-Authenticate` names the token endpoint.';

/**
 * Builds the Docker registry OpenAPI document outside a live Worker request.
 *
 * The routes are not described by the handlers: the token and version-check operations below and
 * the Distribution routes in `paths.ts` are written out here, so the document does not depend on
 * the HTTP edge.
 */
export function createDockerRegistryOpenApiDocument(serverUrl = defaultOpenApiServerUrl) {
  const shell = createOpenApiDocumentation(serverUrl);
  return {
    ...shell,
    components: {
      ...shell.components,
      parameters: distributionParameters(),
    },
    paths: {
      ...tokenAndVersionPaths(),
      ...catalogPath(),
      ...blobPaths(),
      ...startUploadPath(),
      ...uploadSessionPath(),
      ...manifestPaths(),
      ...referrerAndTagPaths(),
    },
  };
}

/**
 * The token operations and the version check, which are not part of the Distribution routes.
 */
function tokenAndVersionPaths() {
  return {
    '/v2/token': {
      get: {
        operationId: 'exchangeDockerBearerToken',
        description:
          'Exchange Docker Basic credentials for a short-lived bearer token. Without credentials ' +
          'the token grants no scopes.',
        parameters: tokenParameters(),
        responses: {
          200: { description: TOKEN_RESPONSE_DESCRIPTION },
          400: errorResponse('Too many scopes were requested.'),
          401: { description: BASIC_CREDENTIALS_REQUIRED },
        },
      },
      post: {
        operationId: 'exchangeDockerBearerTokenPost',
        description:
          'Exchange Docker Basic credentials, or an OAuth2 password grant form, ' +
          'for a short-lived bearer token.',
        parameters: tokenParameters(),
        requestBody: {
          required: false,
          description: 'OAuth2 password grant; `scope` may be space-separated or repeated.',
          content: {
            'application/x-www-form-urlencoded': {
              schema: {
                type: 'object',
                required: ['grant_type', 'username', 'password'],
                properties: {
                  grant_type: { type: 'string', enum: ['password'] },
                  username: { type: 'string' },
                  password: { type: 'string' },
                  scope: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: TOKEN_RESPONSE_DESCRIPTION },
          400: {
            description:
              'The OAuth2 form uses an unsupported grant, is missing credentials or cannot be ' +
              'read, or too many scopes were requested.',
          },
          401: { description: BASIC_CREDENTIALS_REQUIRED },
          413: { description: 'The OAuth2 form body exceeds the maximum size.' },
        },
      },
    },
    '/v2/': {
      get: {
        operationId: 'getV2',
        description: 'Docker Distribution API version check.',
        responses: {
          200: {
            description: 'The Docker registry API is reachable.',
            content: {
              'application/json': {
                schema: { type: 'object', additionalProperties: false },
              },
            },
          },
          401: errorResponse(VERSION_CHALLENGE),
        },
      },
      head: {
        operationId: 'headV2',
        description: 'Docker Distribution API version check without a body.',
        responses: {
          200: emptyResponse('The Docker registry API is reachable.'),
          401: emptyResponse(VERSION_CHALLENGE),
        },
      },
    },
  };
}

/**
 * Query parameters of the token endpoint.
 */
function tokenParameters() {
  return [
    queryParameter(
      'scope',
      'Requested scope, such as `repository:team/api:pull,push`; at most 32.',
      true,
    ),
    queryParameter('service', 'Service name from the challenge.'),
  ];
}

/**
 * Shared path, query and header parameters referenced by the Distribution operations.
 */
function distributionParameters() {
  return {
    DockerRepositoryName: {
      name: 'name',
      in: 'path',
      required: true,
      description: 'Docker repository path, such as `team/api`.',
      schema: { type: 'string' },
    },
    DockerDigest: {
      name: 'digest',
      in: 'path',
      required: true,
      description: 'Content digest in `sha256:<hex>` or `sha512:<hex>` form.',
      schema: { type: 'string' },
    },
    DockerManifestReference: {
      name: 'reference',
      in: 'path',
      required: true,
      description: 'Manifest tag or digest.',
      schema: { type: 'string' },
    },
    DockerUploadUuid: {
      name: 'uuid',
      in: 'path',
      required: true,
      description: 'Blob upload session UUID.',
      schema: { type: 'string' },
    },
  };
}

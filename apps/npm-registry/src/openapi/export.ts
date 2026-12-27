import { OpenApi } from 'effect/http-api';

import { RegistryApi } from '../api/api.ts';

/**
 * Server URL written into the OpenAPI document when the caller does not pass the registry's public
 * URL.
 */
export const defaultOpenApiServerUrl = 'https://registry.example.com';

/**
 * Matches a router parameter such as `:name` and captures its name.
 */
const ROUTE_PARAMETER_PATTERN = /:([A-Za-z_][A-Za-z0-9_-]*)/g;

/**
 * Path of the file-content endpoint as the router matches it. The router needs a parameter before
 * the trailing wildcard (see `FilesGroup`).
 */
const routedFilePath = '/{escapedPackageName}/{versionOrTag}/files/{filePath}/*';

/**
 * Path of the file-content endpoint as the API reference documents it: the tail after `files/` is
 * the file path, whatever its depth.
 */
const documentedFilePath = '/{escapedPackageName}/{versionOrTag}/files/*';

/**
 * Turns a route path as the router registers it (`/:name`) into the path the OpenAPI document lists
 * it under (`/{name}`).
 */
export function documentedPath(routePath: string): string {
  const path = routePath.replaceAll(ROUTE_PARAMETER_PATTERN, '{$1}');
  return path === routedFilePath ? documentedFilePath : path;
}

/**
 * Registry OpenAPI operation shape after group tags are removed for path-based docs grouping.
 */
export type RegistryOpenApiOperation = Omit<OpenApi.OpenAPISpecOperation, 'tags'>;

/**
 * Registry OpenAPI path item keyed by lowercase HTTP method name.
 */
export type RegistryOpenApiPathItem = Partial<
  Record<OpenApi.OpenAPISpecMethodName, RegistryOpenApiOperation>
>;

/**
 * HTTP method keys emitted on generated OpenAPI path items.
 */
const OPENAPI_METHODS: ReadonlyArray<OpenApi.OpenAPISpecMethodName> = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
];

/**
 * Strips group tags from one generated operation and removes the internal `filePath` parameter on
 * the wildcard file-content route.
 */
function transformOperation(
  path: string,
  operation: OpenApi.OpenAPISpecOperation,
): RegistryOpenApiOperation {
  const { tags: _operationTags, ...rest } = operation;
  if (path !== routedFilePath) {
    return rest;
  }

  return {
    ...rest,
    parameters: rest.parameters.filter((parameter) => parameter.name !== 'filePath'),
  };
}

/**
 * Builds the registry OpenAPI document outside a live Worker request, from the `HttpApi` definition
 * the Worker serves.
 *
 * The generator's output is adjusted in the ways the API reference relies on:
 *
 * - Operations carry no group tags (the docs app groups pages by path);
 * - There is no document-level `security` (every operation declares its own);
 * - The bearer scheme is spelled `bearer`;
 * - The file-content endpoint is listed under `/files/*`.
 *
 * The docs app uses it at build time, so API reference generation does not depend on `wrangler dev`
 * or a deployed registry Worker, and the Worker uses it to serve `/-/openapi.json` with its own
 * public URL.
 */
export function createRegistryOpenApiDocument(serverUrl = defaultOpenApiServerUrl) {
  const { tags: _groupTags, security: _noSecurity, ...generated } = OpenApi.fromApi(RegistryApi);
  const paths: Record<string, RegistryOpenApiPathItem> = {};
  for (const [path, item] of Object.entries(generated.paths)) {
    const operations: RegistryOpenApiPathItem = {};
    for (const method of OPENAPI_METHODS) {
      const operation = item[method];
      if (operation !== undefined) {
        operations[method] = transformOperation(path, operation);
      }
    }

    paths[documentedPath(path)] = operations;
  }

  return {
    openapi: generated.openapi,
    info: { ...generated.info, description: 'The npm-compatible API of a Tarlane registry.' },
    servers: [{ url: serverUrl }],
    components: {
      ...generated.components,
      securitySchemes: {
        bearerAuth: { type: 'http' as const, scheme: 'bearer' },
      },
    },
    paths,
  };
}

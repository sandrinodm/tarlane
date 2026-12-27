import { applyD1Migrations } from 'cloudflare:test';
import { Option, Schema } from 'effect';
import { HttpApi } from 'effect/http-api';
import { describe, expect, it } from 'vitest';

import type { RegistryOpenApiOperation, RegistryOpenApiPathItem } from './export.ts';

import referenceJson from '../../reference/npm-registry-api.openapi.json';
import { RegistryApi } from '../api/api.ts';
import { testEnv } from '../test/env.ts';
import { fetchWithRegistryAuthDisabled } from '../test/registry-auth.ts';
import { createRegistryOpenApiDocument, documentedPath } from './export.ts';

it('matches the document the docs site reads', async () => {
  const document = createRegistryOpenApiDocument();
  await expect(`${JSON.stringify(document, null, 2)}\n`).toMatchFileSnapshot('../../openapi.json');
});

type OpenApiDocument = ReturnType<typeof createRegistryOpenApiDocument>;

const ReferenceOperationSchema = Schema.Struct({
  operationId: Schema.optionalKey(Schema.String),
  responses: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
});
const ReferencePathItemSchema = Schema.Struct({
  get: Schema.optionalKey(ReferenceOperationSchema),
  put: Schema.optionalKey(ReferenceOperationSchema),
  post: Schema.optionalKey(ReferenceOperationSchema),
  delete: Schema.optionalKey(ReferenceOperationSchema),
  patch: Schema.optionalKey(ReferenceOperationSchema),
  head: Schema.optionalKey(ReferenceOperationSchema),
  options: Schema.optionalKey(ReferenceOperationSchema),
});

const ReferenceOpenApiSchema = Schema.Struct({
  openapi: Schema.String,
  info: Schema.Struct({ title: Schema.String }),
  paths: Schema.Record(Schema.String, ReferencePathItemSchema),
});

const ErrorBodySchema = Schema.Struct({
  error: Schema.optionalKey(Schema.String),
});

const npmReference = Schema.decodeSync(ReferenceOpenApiSchema)(referenceJson);
const runtimeDocumentedMethods = new Set(['GET', 'PUT', 'POST', 'DELETE']);
const excludedRuntimeDocumentationRoutes = new Set(['/-/docs', '/-/openapi.json']);

type RuntimeRoute = {
  method: string;
  path: string;
};

function pathNames(document: OpenApiDocument): Array<string> {
  return Object.keys(document.paths).toSorted();
}

function operationForMethod(
  item: RegistryOpenApiPathItem | undefined,
  method: string,
): RegistryOpenApiOperation | undefined {
  if (item === undefined) {
    return undefined;
  }

  switch (method.toLowerCase()) {
    case 'get': {
      return item.get;
    }
    case 'put': {
      return item.put;
    }
    case 'post': {
      return item.post;
    }
    case 'delete': {
      return item.delete;
    }
    case 'options': {
      return item.options;
    }
    case 'head': {
      return item.head;
    }
    case 'patch': {
      return item.patch;
    }
    case 'trace': {
      return item.trace;
    }
    default: {
      return undefined;
    }
  }
}

/**
 * The routes the edge mounts: one per endpoint of the API definition the router is built from (the
 * docs routes are added separately and excluded).
 */
function mountedRuntimeRoutes(): Array<RuntimeRoute> {
  const routes: Array<RuntimeRoute> = [];
  HttpApi.reflect(RegistryApi, {
    onGroup: () => {},
    onEndpoint: ({ endpoint }) => {
      routes.push({ method: endpoint.method, path: endpoint.path });
    },
  });
  return routes;
}

function documentedRuntimeRouteGaps(document: OpenApiDocument): Array<string> {
  const seenRoutes = new Set<string>();
  const gaps: Array<string> = [];

  for (const route of mountedRuntimeRoutes()) {
    if (!runtimeDocumentedMethods.has(route.method)) {
      continue;
    }

    if (excludedRuntimeDocumentationRoutes.has(route.path)) {
      continue;
    }

    const openApiPath = documentedPath(route.path);
    const routeKey = `${route.method} ${openApiPath}`;
    if (seenRoutes.has(routeKey)) {
      continue;
    }

    seenRoutes.add(routeKey);
    if (operationForMethod(document.paths[openApiPath], route.method) === undefined) {
      gaps.push(routeKey);
    }
  }

  return gaps.toSorted();
}

function duplicateEquivalentTemplatedPaths(paths: Array<string>): Array<string> {
  const seen = new Map<string, string>();
  const duplicates: Array<string> = [];

  for (const path of paths) {
    const signature = path.replaceAll(/\{[^}]+\}/g, '{}');
    const existing = seen.get(signature);
    if (existing !== undefined) {
      duplicates.push(`${existing} == ${path}`);
      continue;
    }

    seen.set(signature, path);
  }

  return duplicates;
}

describe('createRegistryOpenApiDocument', () => {
  it('pins the npm Registry API reference document used for compatibility checks', () => {
    expect(npmReference.openapi).toBe('3.0.3');
    expect(npmReference.info.title).toBe('npm Registry API');
  });

  it.each([
    ['/-/npm/v1/tokens', 'post', 'createToken', '201'] as const,
    ['/-/npm/v1/tokens', 'get', 'listTokens', '200'] as const,
    ['/-/npm/v1/tokens/token/{token}', 'delete', 'deleteToken', '204'] as const,
  ])(
    'keeps the npm reference token operation %s %s pinned as %s',
    (path, method, operationId, successStatus) => {
      const operation = npmReference.paths[path]?.[method];
      expect(operation?.operationId).toBe(operationId);
      expect(operation?.responses?.[successStatus]).toBeDefined();
    },
  );

  it('exports registry OpenAPI paths without requiring a running Worker', () => {
    const document = createRegistryOpenApiDocument('https://registry.test.example');
    const paths = pathNames(document);

    expect(document.openapi).toBe('3.1.0');
    expect(document.info.title).toBe('Tarlane NPM Registry API');
    expect(document.servers[0]?.url).toBe('https://registry.test.example');
    expect(paths).toContain('/-/ping');
    expect(paths).toContain('/-/whoami');
    expect(paths).toContain('/{escapedPackageName}');
    expect(paths).toContain('/{escapedPackageName}/{versionOrTag}');
    expect(paths).toContain('/{escapedPackageName}/-/{tarballName}');
    expect(paths).toContain('/-/v1/search');
    expect(paths).toContain('/-/package/{escapedPackageName}/visibility');
    expect(paths).toContain('/-/package/{escapedPackageName}/access');
    expect(paths).not.toContain('/{package}');
    expect(paths).not.toContain('/{scope}/{package}');
    expect(paths).not.toContain('/{first}/{second}');
    expect(paths).not.toContain('/{first}/{second}/{third}');
    expect(paths).not.toContain('/{scope}/{package}/-/{tarball}');
    expect(paths).not.toContain('/{package}/-rev/{rev}');
    expect(paths).not.toContain('/{scope}/{package}/-rev/{rev}');
    expect(paths).not.toContain('/-/package/{package}/dist-tags');
    expect(paths).not.toContain('/-/package/{scope}/{package}/dist-tags');
    expect(paths).not.toContain('/-/package/{package}/dist-tags/{tag}');
    expect(paths).not.toContain('/-/package/{scope}/{package}/dist-tags/{tag}');
    expect(paths).toContain('/-/npm/v1/tokens');
    expect(paths).toContain('/-/npm/v1/tokens/token/{token}');
    expect(paths).toContain('/-/npm/v1/user');
    expect(paths).not.toContain('/-/package/{package}/trust');
    expect(paths).not.toContain('/-/package/{package}/trust/{config-uuid}');
    expect(paths).not.toContain('/-/admin/events');
    expect(paths).not.toContain('/-/admin/publish-attempts');
    expect(paths).not.toContain('/-/admin/maintenance/publish-cleanup');
    expect(paths).not.toContain('/-/admin/packages/{package}/purge');
    expect(paths).not.toContain('/-/admin/packages/{scope}/{package}/purge');
    expect(paths).not.toContain('/-/package/{package}/visibility');
    expect(paths).not.toContain('/-/package/{package}/access');
    expect(paths).not.toContain('/-/docs');
    expect(paths).not.toContain('/-/openapi.json');
    expect(duplicateEquivalentTemplatedPaths(paths)).toEqual([]);
    expect(document.paths['/-/ping']?.get?.security).toEqual([{ bearerAuth: [] }]);
    expect(document.paths['/-/whoami']?.get?.operationId).toBe('whoami');
    expect(document.paths['/{escapedPackageName}']?.get?.operationId).toBe('getPackageMetadata');
    expect(document.paths['/{escapedPackageName}']?.get?.responses[200]).toBeDefined();
    expect(document.paths['/{escapedPackageName}/{versionOrTag}']?.get?.operationId).toBe(
      'getPackageVersion',
    );
    expect(
      document.paths['/{escapedPackageName}/{versionOrTag}']?.get?.responses[200],
    ).toBeDefined();
    expect(document.paths['/{escapedPackageName}/-/{tarballName}']?.get?.operationId).toBe(
      'downloadPackageTarball',
    );
    expect(
      document.paths['/{escapedPackageName}/-/{tarballName}']?.get?.responses[200],
    ).toBeDefined();
    expect(document.paths['/{escapedPackageName}']?.put?.security).toEqual([{ bearerAuth: [] }]);
    expect(document.paths['/-/v1/search']?.get?.security).toEqual([{ bearerAuth: [] }]);
    expect(document.paths['/-/v1/search']?.get?.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'text',
          in: 'query',
          schema: expect.objectContaining({ type: 'string', default: '' }),
        }),
        expect.objectContaining({
          name: 'size',
          in: 'query',
          schema: expect.objectContaining({
            type: 'integer',
            minimum: 1,
            maximum: 250,
            default: 20,
          }),
        }),
        expect.objectContaining({
          name: 'from',
          in: 'query',
          schema: expect.objectContaining({
            type: 'integer',
            minimum: 0,
            maximum: 1000,
            default: 0,
          }),
        }),
      ]),
    );
    expect(document.paths['/-/package/{escapedPackageName}/visibility']?.get?.operationId).toBe(
      'getPackageVisibility',
    );
    expect(document.paths['/-/package/{escapedPackageName}/access']?.post?.operationId).toBe(
      'setPackageAccess',
    );
    expect(
      document.paths['/-/npm/v1/oidc/token/exchange/package/{package_name}']?.post?.operationId,
    ).toBe('exchangeOidcToken');
    expect(document.paths['/-/tarlane/v1/oidc/token/exchange/install']?.post?.operationId).toBe(
      'exchangeOidcInstallToken',
    );
    expect(
      document.paths['/-/tarlane/v1/oidc/token/exchange/install']?.post?.responses[201],
    ).toBeDefined();
  });

  it('documents every mounted runtime registry route except the docs endpoints', () => {
    const document = createRegistryOpenApiDocument('https://registry.test.example');
    expect(documentedRuntimeRouteGaps(document)).toEqual([]);
  });

  it('describes every response of every operation, never by the name of its schema', () => {
    const document = createRegistryOpenApiDocument('https://registry.test.example');
    const generic = new Set([
      'Success',
      'Error',
      '<No Content>',
      'ErrorResponse',
      'OidcExchangeMessage',
    ]);
    const problems: Array<string> = [];

    for (const [path, item] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(item)) {
        const label = `${method.toUpperCase()} ${path}`;
        if (operation.description === undefined) {
          problems.push(`${label}: no operation id or description`);
        }

        if ('tags' in operation) {
          problems.push(`${label}: has tags`);
        }

        if (JSON.stringify(operation.security) !== JSON.stringify([{ bearerAuth: [] }])) {
          problems.push(`${label}: security is ${JSON.stringify(operation.security)}`);
        }

        for (const [status, response] of Object.entries(operation.responses)) {
          const { description } = response;
          if (
            description.length === 0 ||
            generic.has(description) ||
            /^[A-Z][A-Za-z]+Response$/.test(description)
          ) {
            problems.push(`${label} ${status}: description is "${description}"`);
          }
        }
      }
    }

    expect(problems).toEqual([]);
    expect('tags' in document).toBe(false);
    expect('security' in document).toBe(false);
    expect(document.components.securitySchemes).toEqual({
      bearerAuth: { type: 'http', scheme: 'bearer' },
    });
  });

  it('declares an empty 200 for setPackageAccess, which answers without a body', () => {
    const document = createRegistryOpenApiDocument('https://registry.example.com');
    const ok = document.paths['/-/package/{escapedPackageName}/access']?.post?.responses[200];
    expect(ok).toBeDefined();
    expect(ok?.content).toBeUndefined();
  });

  it('lists the file-content endpoint under /files/* and keeps its two path parameters', () => {
    const document = createRegistryOpenApiDocument('https://registry.test.example');
    const operation = document.paths['/{escapedPackageName}/{versionOrTag}/files/*']?.get;
    expect(operation).toBeDefined();
    expect(operation?.operationId).toBe('getPackageFile');
    expect(operation?.parameters.map((parameter) => parameter.name)).toEqual([
      'escapedPackageName',
      'versionOrTag',
    ]);
    expect(Object.keys(document.paths).filter((path) => path.includes('{filePath}'))).toEqual([]);
  });

  it('serves every documented operation: none of them answers with the router fallback', async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const document = createRegistryOpenApiDocument('https://registry.test.example');
    const operations = Object.entries(document.paths).flatMap(([path, item]) =>
      Object.keys(item).map((method) => ({ path, method })),
    );
    const results = await Promise.all(
      operations.map(async ({ path, method }) => {
        const url = path.replace('/files/*', '/files/index.js').replaceAll(/\{[^}]+\}/g, 'x');
        const response = await fetchWithRegistryAuthDisabled(testEnv, url, {
          method: method.toUpperCase(),
        });
        const decoded = Schema.decodeUnknownOption(ErrorBodySchema)(
          await response.json().catch(() => ({})),
        );
        const errorMessage = Option.isSome(decoded) ? decoded.value.error : undefined;
        // Handlers answer 404 with their own messages; only the router's fallback says this.
        return errorMessage === 'route not found' ? `${method.toUpperCase()} ${path}` : null;
      }),
    );
    const missing = results.filter((entry): entry is string => entry !== null);
    expect(missing).toEqual([]);
  });
});

import type { Schema } from 'effect';

import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

import { testEnv } from '../../test/env.ts';
import {
  fetchWithRegistryAuthDisabled,
  fetchWithRegistryAuthRequired,
  registryAuthHeaders,
  seedRegistryAuthToken,
} from '../../test/registry-auth.ts';

type OpenApiDocument = {
  openapi?: string;
  info?: {
    title?: string;
    version?: string;
  };
  paths?: Record<string, PathItem>;
  components?: {
    schemas?: Schema.JsonObject;
    securitySchemes?: Schema.JsonObject;
  };
};

type PathItem = {
  get?: {
    operationId?: string;
    parameters?: Array<ParameterObject>;
    responses?: Record<string, ResponseObject>;
  };
  put?: {
    operationId?: string;
    responses?: Record<string, ResponseObject>;
  };
  delete?: {
    operationId?: string;
    responses?: Record<string, ResponseObject>;
  };
  post?: {
    operationId?: string;
    responses?: Record<string, ResponseObject>;
  };
};

type ResponseObject = {
  description?: string;
  content?: Schema.JsonObject;
};

type ParameterObject = {
  name?: string;
  in?: string;
  schema?: {
    default?: unknown;
    maximum?: number;
    minimum?: number;
    type?: string;
  };
};

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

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

describe('GET /-/openapi.json', () => {
  it('returns an OpenAPI 3.1 document for the public registry API routes', async () => {
    const response = await fetchWithRegistryAuthDisabled(testEnv, '/-/openapi.json');
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('application/json');

    const document = await response.json<OpenApiDocument>();
    const pathNames = Object.keys(document.paths ?? {});

    expect(document.openapi).toBe('3.1.0');
    expect(document.info?.title).toBe('Tarlane NPM Registry API');
    expect(document.info?.version).toBe('0.1.0');
    expect(document.paths?.['/-/ping']).toBeDefined();
    expect(document.paths?.['/{package}']).toBeUndefined();
    expect(document.paths?.['/{scope}/{package}']).toBeUndefined();
    expect(document.paths?.['/{escapedPackageName}']).toBeDefined();
    expect(document.paths?.['/{escapedPackageName}/{versionOrTag}']).toBeDefined();
    expect(document.paths?.['/{escapedPackageName}/-/{tarballName}']).toBeDefined();
    expect(document.paths?.['/{first}/{second}']).toBeUndefined();
    expect(document.paths?.['/{first}/{second}/{third}']).toBeUndefined();
    expect(document.paths?.['/{scope}/{package}/-/{tarball}']).toBeUndefined();
    expect(document.paths?.['/{package}/-rev/{rev}']).toBeUndefined();
    expect(document.paths?.['/{scope}/{package}/-rev/{rev}']).toBeUndefined();
    expect(document.paths?.['/-/admin/packages/{package}/purge']).toBeUndefined();
    expect(document.paths?.['/-/admin/packages/{scope}/{package}/purge']).toBeUndefined();
    expect(document.paths?.['/-/package/{package}/dist-tags']).toBeUndefined();
    expect(document.paths?.['/-/package/{scope}/{package}/dist-tags']).toBeUndefined();
    expect(document.paths?.['/-/package/{package}/dist-tags/{tag}']).toBeUndefined();
    expect(document.paths?.['/-/package/{scope}/{package}/dist-tags/{tag}']).toBeUndefined();
    expect(document.paths?.['/-/package/{escapedPackageName}/visibility']?.get?.operationId).toBe(
      'getPackageVisibility',
    );
    expect(
      document.paths?.['/-/package/{escapedPackageName}/visibility']?.get?.responses?.['200'],
    ).toBeDefined();
    expect(document.paths?.['/-/package/{escapedPackageName}/access']?.post?.operationId).toBe(
      'setPackageAccess',
    );
    expect(
      document.paths?.['/-/package/{escapedPackageName}/access']?.post?.responses?.['200'],
    ).toBeDefined();
    expect(document.paths?.['/-/v1/search']?.get?.responses?.['200']?.description).toContain(
      'search',
    );
    expect(document.paths?.['/-/v1/search']?.get?.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'text', in: 'query' }),
        expect.objectContaining({
          name: 'size',
          in: 'query',
          schema: expect.objectContaining({ minimum: 1, maximum: 250, default: 20 }),
        }),
        expect.objectContaining({
          name: 'from',
          in: 'query',
          schema: expect.objectContaining({ minimum: 0, maximum: 1000, default: 0 }),
        }),
      ]),
    );
    expect(
      document.paths?.['/-/npm/v1/security/advisories/bulk']?.post?.responses?.['501']?.description,
    ).toContain('advisory');
    expect(
      document.paths?.['/-/npm/v1/security/audits/quick']?.post?.responses?.['501']?.description,
    ).toContain('audit');
    expect(document.paths?.['/-/admin/events']).toBeUndefined();
    expect(document.paths?.['/-/admin/publish-attempts']).toBeUndefined();
    expect(document.paths?.['/-/admin/maintenance/publish-cleanup']).toBeUndefined();
    expect(duplicateEquivalentTemplatedPaths(pathNames)).toEqual([]);
    expect(document.components?.schemas?.ErrorResponse).toBeDefined();
    expect(document.components?.securitySchemes?.bearerAuth).toBeDefined();
    expect(document.paths?.['/-/npm/v1/tokens']?.get?.operationId).toBe('listTokens');
    expect(document.paths?.['/-/npm/v1/tokens/token/{token}']?.delete?.operationId).toBe(
      'deleteToken',
    );
    expect(document.paths?.['/-/package/{package}/trust']).toBeUndefined();
    expect(document.paths?.['/-/package/{package}/trust/{config-uuid}']).toBeUndefined();
    expect(document.paths?.['/-/npm/v1/oidc/token/exchange/package/{package_name}']).toBeDefined();
    expect(
      document.paths?.['/-/npm/v1/oidc/token/exchange/package/{package_name}']?.post?.operationId,
    ).toBe('exchangeOidcToken');
    expect(
      document.paths?.['/-/npm/v1/oidc/token/exchange/package/{package_name}']?.post?.responses?.[
        '201'
      ],
    ).toBeDefined();
    expect(document.paths?.['/{escapedPackageName}']?.get?.operationId).toBe('getPackageMetadata');
    expect(document.paths?.['/{escapedPackageName}']?.get?.responses?.['200']).toBeDefined();
    expect(document.paths?.['/{escapedPackageName}']?.get?.responses?.['304']).toBeDefined();
    expect(document.paths?.['/{escapedPackageName}/{versionOrTag}']?.get?.operationId).toBe(
      'getPackageVersion',
    );
    expect(
      document.paths?.['/{escapedPackageName}/{versionOrTag}']?.get?.responses?.['200'],
    ).toBeDefined();
    expect(document.paths?.['/{escapedPackageName}/-/{tarballName}']?.get?.operationId).toBe(
      'downloadPackageTarball',
    );
    expect(
      document.paths?.['/{escapedPackageName}/-/{tarballName}']?.get?.responses?.['200'],
    ).toBeDefined();
    expect(
      document.paths?.['/{escapedPackageName}/-/{tarballName}']?.get?.responses?.['304'],
    ).toBeDefined();
    expect(document.paths?.['/{escapedPackageName}']?.put?.operationId).toBe('publish');
    expect(document.paths?.['/{escapedPackageName}']?.put?.responses?.['200']).toBeDefined();
    expect(document.paths?.['/{escapedPackageName}']?.put?.responses?.['201']).toBeUndefined();
  });

  it('requires a valid registry bearer token when registry auth is enabled', async () => {
    const token = await seedRegistryAuthToken(testEnv, 'docs-route-private-mode-openapi');

    const unauthenticated = await fetchWithRegistryAuthRequired(testEnv, '/-/openapi.json');
    const invalid = await fetchWithRegistryAuthRequired(testEnv, '/-/openapi.json', {
      headers: { Authorization: 'Bearer invalid-token' },
    });
    const authenticated = await fetchWithRegistryAuthRequired(testEnv, '/-/openapi.json', {
      headers: registryAuthHeaders(token),
    });

    expect(unauthenticated.status).toBe(401);
    await expect(unauthenticated.json()).resolves.toMatchObject({ code: 'E_AUTH_REQUIRED' });
    expect(invalid.status).toBe(401);
    expect(authenticated.status).toBe(200);
    expect(authenticated.headers.get('Content-Type')).toContain('application/json');
  });
});

describe('GET /-/docs', () => {
  it('serves Scalar API Reference HTML with a pinned SRI script and strict CSP', async () => {
    const response = await fetchWithRegistryAuthDisabled(testEnv, '/-/docs');
    const html = await response.text();
    const csp = response.headers.get('Content-Security-Policy') ?? '';

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('text/html');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain('script-src https://cdn.jsdelivr.net/npm/@scalar/api-reference@');
    expect(csp).toContain("'sha384-");
    expect(csp).not.toContain("script-src 'unsafe-inline'");
    expect(html).toContain('/-/openapi.json');
    expect(html).toMatch(
      /src="https:\/\/cdn\.jsdelivr\.net\/npm\/@scalar\/api-reference@\d+\.\d+\.\d+\//,
    );
    expect(html).toMatch(/integrity="sha384-[A-Za-z0-9+/=]+"/);
    expect(html).toContain('crossorigin="anonymous"');
    expect(html).not.toContain('<script type="module">');
  });

  it('requires a valid registry bearer token when registry auth is enabled', async () => {
    const token = await seedRegistryAuthToken(testEnv, 'docs-route-private-mode-html');

    const unauthenticated = await fetchWithRegistryAuthRequired(testEnv, '/-/docs');
    const authenticated = await fetchWithRegistryAuthRequired(testEnv, '/-/docs', {
      headers: registryAuthHeaders(token),
    });

    expect(unauthenticated.status).toBe(401);
    expect(authenticated.status).toBe(200);
    expect(authenticated.headers.get('Content-Type')).toContain('text/html');
  });
});

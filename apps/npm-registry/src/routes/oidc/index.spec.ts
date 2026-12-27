import { applyD1Migrations } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { Schema } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';

import referenceJson from '../../../reference/npm-registry-api.openapi.json';
import { testEnv } from '../../test/env.ts';
import { fetchWithRegistryAuthRequired } from '../../test/registry-auth.ts';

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
  paths: Schema.Record(Schema.String, ReferencePathItemSchema),
});

const npmReference = Schema.decodeSync(ReferenceOpenApiSchema)(referenceJson);

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe('OIDC token exchange route', () => {
  it('keeps the npm reference OIDC token exchange operation pinned', () => {
    const operation =
      npmReference.paths['/-/npm/v1/oidc/token/exchange/package/{package_name}']?.post;
    expect(operation?.operationId).toBe('exchangeOidcToken');
    expect(operation?.responses?.['201']).toBeDefined();
  });

  it('returns npm-shaped unauthorized errors for missing bearer OIDC tokens', async () => {
    const packageName = await seedPackage();
    const response = await exports.default.fetch(exchangeUrl(packageName), {
      method: 'POST',
    });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      message: 'OIDC token exchange error - unauthorized',
    });
  });

  it('returns npm-shaped unauthorized errors for non-bearer auth', async () => {
    const packageName = await seedPackage();
    const response = await exports.default.fetch(exchangeUrl(packageName), {
      method: 'POST',
      headers: {
        Authorization: 'Basic not-an-oidc-token',
      },
    });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      message: 'OIDC token exchange error - unauthorized',
    });
  });

  it('does not reveal whether a package exists to unauthenticated callers', async () => {
    const existing = await seedPackage();
    const init = {
      method: 'POST',
      headers: { Authorization: `Bearer ${syntacticallyPlausibleJwt()}` },
    };
    const missing = await exports.default.fetch(
      exchangeUrl(`pkg-oidc-missing-${crypto.randomUUID()}`),
      init,
    );
    const found = await exports.default.fetch(exchangeUrl(existing), init);

    expect(missing.status).toBe(401);
    expect(found.status).toBe(401);
    await expect(missing.text()).resolves.toBe(await found.text());
  });

  it('returns unauthorized from the domain helper for invalid OIDC tokens on existing packages', async () => {
    const packageName = await seedPackage();
    const response = await exports.default.fetch(exchangeUrl(packageName), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${syntacticallyPlausibleJwt()}`,
      },
    });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      message: 'OIDC token exchange error - unauthorized',
    });
  });

  it('decodes encoded scoped package names before exchanging tokens', async () => {
    const packageName = await seedPackage(`@scope-${crypto.randomUUID()}/pkg`);
    const response = await exports.default.fetch(exchangeUrl(packageName), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${syntacticallyPlausibleJwt()}`,
      },
    });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      message: 'OIDC token exchange error - unauthorized',
    });
  });

  it('keeps provider bearer-token authentication when registry auth is enabled', async () => {
    const response = await fetchWithRegistryAuthRequired(
      testEnv,
      `/-/npm/v1/oidc/token/exchange/package/${encodeURIComponent(`pkg-oidc-missing-${crypto.randomUUID()}`)}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${syntacticallyPlausibleJwt()}`,
        },
      },
    );
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      message: 'OIDC token exchange error - unauthorized',
    });
  });
});

describe('OIDC install exchange route', () => {
  const installUrl = 'http://localhost/-/tarlane/v1/oidc/token/exchange/install';

  it('returns the generic unauthorized error without a bearer OIDC token', async () => {
    const response = await exports.default.fetch(installUrl, { method: 'POST' });
    expect(response.status).toBe(401);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    await expect(response.json()).resolves.toEqual({
      message: 'OIDC token exchange error - unauthorized',
    });
  });

  it('bypasses registry-wide authentication and rejects unverifiable tokens with the same error', async () => {
    const response = await fetchWithRegistryAuthRequired(
      testEnv,
      '/-/tarlane/v1/oidc/token/exchange/install',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${syntacticallyPlausibleJwt()}`,
          'X-Tarlane-Deployment-Id': 'dpl_123',
        },
      },
    );
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      message: 'OIDC token exchange error - unauthorized',
    });
  });

  it('keeps registry authentication on other Tarlane paths', async () => {
    const response = await fetchWithRegistryAuthRequired(
      testEnv,
      '/-/tarlane/v1/oidc/token/exchange/install/extra',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${syntacticallyPlausibleJwt()}` },
      },
    );
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ code: 'E_AUTH_REQUIRED' });
  });
});

async function seedPackage(name = `pkg-oidc-route-${crypto.randomUUID()}`): Promise<string> {
  const normalizedName = name.toLowerCase();
  const scope = normalizedName.startsWith('@') ? normalizedName.split('/')[0] : null;
  await testEnv.DB.prepare(
    `
      INSERT INTO npm_packages (
        name,
        normalized_name,
        scope,
        visibility,
        metadata_rev,
        created_at,
        updated_at
      )
      VALUES (?, ?, ?, 'private', ?, unixepoch(), unixepoch())
    `,
  )
    .bind(normalizedName, normalizedName, scope, `1-${crypto.randomUUID()}`)
    .run();

  return normalizedName;
}

function exchangeUrl(packageName: string): string {
  return `http://localhost/-/npm/v1/oidc/token/exchange/package/${encodeURIComponent(packageName)}`;
}

function syntacticallyPlausibleJwt(): string {
  return [
    base64UrlEncodeJson({ typ: 'JWT', alg: 'ES256', kid: 'kid-route-test' }),
    base64UrlEncodeJson({
      iss: 'https://token.actions.githubusercontent.com',
      sub: 'repo:tarlane-dev/registry:ref:refs/heads/main',
      aud: 'npm:registry.npmjs.org',
      exp: 1_900_000_300,
      iat: 1_899_999_970,
      repository: 'tarlane-dev/registry',
    }),
    'invalid-signature',
  ].join('.');
}

function base64UrlEncodeJson(value: unknown): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

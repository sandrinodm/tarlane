import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

import { testEnv } from '../../test/env.ts';
import {
  fetchWithRegistryAuthDisabled,
  fetchWithRegistryAuthRequired,
  registryAuthHeaders,
  seedRegistryAuthToken,
} from '../../test/registry-auth.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe('GET /-/ping', () => {
  it('returns a no-store JSON health response', async () => {
    const response = await fetchWithRegistryAuthDisabled(testEnv, '/-/ping');
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('application/json');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it('does not require authorization when registry auth is disabled', async () => {
    const response = await fetchWithRegistryAuthDisabled(testEnv, '/-/ping', {
      headers: {
        Authorization: 'Bearer invalid',
      },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it('requires a valid registry bearer token when registry auth is enabled', async () => {
    const token = await seedRegistryAuthToken(testEnv, 'health-route-private-mode');

    const unauthenticated = await fetchWithRegistryAuthRequired(testEnv, '/-/ping');
    const invalid = await fetchWithRegistryAuthRequired(testEnv, '/-/ping', {
      headers: { Authorization: 'Bearer invalid-token' },
    });
    const authenticated = await fetchWithRegistryAuthRequired(testEnv, '/-/ping', {
      headers: registryAuthHeaders(token),
    });

    expect(unauthenticated.status).toBe(401);
    await expect(unauthenticated.json()).resolves.toMatchObject({ code: 'E_AUTH_REQUIRED' });
    expect(invalid.status).toBe(401);
    expect(authenticated.status).toBe(200);
    await expect(authenticated.json()).resolves.toEqual({ ok: true });
  });
});

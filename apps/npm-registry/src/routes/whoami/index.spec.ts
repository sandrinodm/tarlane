import { hashTokenSecret, maskTokenSecret, tokenPrefixForSecret } from '@tarlane/credentials';
import { applyD1Migrations } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';

import { testEnv } from '../../test/env.ts';
import {
  fetchWithRegistryAuthRequired,
  registryAuthHeaders,
  seedRegistryTokenOwner,
} from '../../test/registry-auth.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe('GET /-/whoami', () => {
  it('requires a valid bearer token', async () => {
    const response = await exports.default.fetch('http://localhost/-/whoami');
    expect(response.status).toBe(401);
    // npm prints `error`, so it carries the message rather than the family.
    await expect(response.json()).resolves.toMatchObject({
      error: 'authentication required',
      type: 'unauthorized',
    });
  });

  it('returns the npm-compatible username for the authenticated token', async () => {
    const token = await seedToken('whoami-user');
    const response = await exports.default.fetch('http://localhost/-/whoami', {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      username: 'whoami-user',
    });
  });

  it('enforces token CIDR restrictions before returning identity', async () => {
    const token = await seedToken('whoami-cidr-user', ['203.0.113.0/24']);
    const denied = await exports.default.fetch('http://localhost/-/whoami', {
      headers: {
        Authorization: `Bearer ${token}`,
        'CF-Connecting-IP': '198.51.100.42',
      },
    });
    const allowed = await exports.default.fetch('http://localhost/-/whoami', {
      headers: {
        Authorization: `Bearer ${token}`,
        'CF-Connecting-IP': '203.0.113.42',
      },
    });

    expect(denied.status).toBe(401);
    await expect(denied.json()).resolves.toMatchObject({
      type: 'unauthorized',
      code: 'E_AUTH_REQUIRED',
    });
    expect(allowed.status).toBe(200);
    await expect(allowed.json()).resolves.toEqual({
      username: 'whoami-cidr-user',
    });
  });

  it('continues to return identity for a valid registry bearer token when registry auth is enabled', async () => {
    const token = await seedToken('whoami-private-mode-user');

    const unauthenticated = await fetchWithRegistryAuthRequired(testEnv, '/-/whoami');
    const authenticated = await fetchWithRegistryAuthRequired(testEnv, '/-/whoami', {
      headers: registryAuthHeaders(token),
    });

    expect(unauthenticated.status).toBe(401);
    await expect(unauthenticated.json()).resolves.toMatchObject({ code: 'E_AUTH_REQUIRED' });
    expect(authenticated.status).toBe(200);
    await expect(authenticated.json()).resolves.toEqual({
      username: 'whoami-private-mode-user',
    });
  });
});

async function seedToken(name: string, cidrWhitelist: Array<string> = []): Promise<string> {
  const id = `token-${crypto.randomUUID()}`;
  const token = `fnt_${crypto.randomUUID().replaceAll('-', '')}`;
  const ownerUserId = await seedRegistryTokenOwner(testEnv, id);
  await testEnv.DB.prepare(
    `
      INSERT INTO npm_tokens (
        id,
        name,
        token_prefix,
        token_hash,
        token_mask,
        owner_user_id,
        kind,
        cidr_whitelist_json
      )
      VALUES (?, ?, ?, ?, ?, ?, 'automation', ?)
    `,
  )
    .bind(
      id,
      name,
      tokenPrefixForSecret(token),
      await hashTokenSecret(token),
      maskTokenSecret(token),
      ownerUserId,
      JSON.stringify(cidrWhitelist),
    )
    .run();

  return token;
}

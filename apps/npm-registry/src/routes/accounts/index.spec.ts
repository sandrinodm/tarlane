import { hashTokenSecret, maskTokenSecret, tokenPrefixForSecret } from '@tarlane/credentials';
import { applyD1Migrations } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';

import type { SeededRegistryToken } from '../../test/registry-auth.ts';

import { testEnv } from '../../test/env.ts';
import { registryAuthHeaders, seedRegistryAuthToken } from '../../test/registry-auth.ts';

type TokenListResponseBody = {
  objects: Array<{ key: string; name?: string; revoked?: boolean; token?: string }>;
  total: number;
};

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe('npm account routes', () => {
  it('lists the owner tokens redacted for admin tokens, without other users or revoked tokens', async () => {
    const caller = await seedRegistryAuthToken(testEnv, 'ci-publisher');
    const owner = await testEnv.DB.prepare('SELECT owner_user_id FROM npm_tokens WHERE id = ?')
      .bind(caller.id)
      .first<{ owner_user_id: string }>();
    await testEnv.DB.prepare(
      `
        INSERT INTO npm_tokens (id, name, token_prefix, token_hash, token_mask, owner_user_id, kind, revoked_at)
        VALUES ('token-revoked-sibling', 'old', 'prefix-revoked', 'hash-revoked', 'fnt_old...0000', ?, 'automation', 1)
      `,
    )
      .bind(owner?.owner_user_id)
      .run();
    await seedRegistryAuthToken(testEnv, 'someone-else');

    const response = await exports.default.fetch('http://localhost/-/npm/v1/tokens', {
      headers: registryAuthHeaders(caller),
    });
    const body = await response.json<TokenListResponseBody>();

    expect(response.status).toBe(200);
    expect(body.total).toBe(1);
    expect(body.objects[0]).toMatchObject({ key: caller.id, name: 'ci-publisher', revoked: false });
    expect(String(body.objects[0]?.token)).not.toBe(caller.secret);
  });

  it('shows automation tokens only themselves, never their owner sibling tokens', async () => {
    const admin = await seedRegistryAuthToken(testEnv, 'owner-admin');
    const ownerUserId = await ownerOf(admin);
    await setRole(ownerUserId, 'member');
    const ci = await seedAutomationToken('scoped-ci', ownerUserId);
    const response = await exports.default.fetch('http://localhost/-/npm/v1/tokens', {
      headers: registryAuthHeaders(ci),
    });
    const body = await response.json<TokenListResponseBody>();

    expect(response.status).toBe(200);
    expect(body.total).toBe(1);
    expect(body.objects.map((token) => token.key)).toEqual([ci.id]);
  });

  it('withholds the owner email and name from automation tokens', async () => {
    const admin = await seedRegistryAuthToken(testEnv, 'profile-owner');
    const ownerUserId = await ownerOf(admin);
    await setRole(ownerUserId, 'member');
    const ci = await seedAutomationToken('profile-ci', ownerUserId);
    const response = await exports.default.fetch('http://localhost/-/npm/v1/user', {
      headers: registryAuthHeaders(ci),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      name: 'profile-ci',
      email: null,
      email_verified: false,
      fullname: null,
    });
  });

  it('treats automation tokens of a dashboard admin as administrator tokens', async () => {
    const admin = await seedRegistryAuthToken(testEnv, 'adminowned-owner');
    const ownerUserId = await ownerOf(admin);
    const ci = await seedAutomationToken('adminowned-ci', ownerUserId);
    const tokensResponse = await exports.default.fetch('http://localhost/-/npm/v1/tokens', {
      headers: registryAuthHeaders(ci),
    });
    const body = await tokensResponse.json<{ total: number }>();
    await setRole(ownerUserId, 'member');
    const demoted = await exports.default.fetch('http://localhost/-/npm/v1/tokens', {
      headers: registryAuthHeaders(ci),
    });
    const demotedBody = await demoted.json<{ total: number }>();

    expect(body.total).toBe(2);
    expect(demotedBody.total).toBe(1);
  });

  it('keeps a read-only admin-owned token from reading its owner tokens and profile', async () => {
    const admin = await seedRegistryAuthToken(testEnv, 'readonly-owner');
    const ownerUserId = await ownerOf(admin);
    const reader = await seedAutomationToken('readonly-ci', ownerUserId, 0);
    const tokensResponse = await exports.default.fetch('http://localhost/-/npm/v1/tokens', {
      headers: registryAuthHeaders(reader),
    });
    const profile = await exports.default.fetch('http://localhost/-/npm/v1/user', {
      headers: registryAuthHeaders(reader),
    });
    const body = await tokensResponse.json<TokenListResponseBody>();
    expect(body.total).toBe(1);
    expect(body.objects.map((token) => token.key)).toEqual([reader.id]);
    await expect(profile.json()).resolves.toMatchObject({
      name: 'readonly-ci',
      email: null,
      fullname: null,
    });
  });

  it('returns the profile of the token owner', async () => {
    const caller = await seedRegistryAuthToken(testEnv, 'profile-reader');
    const response = await exports.default.fetch('http://localhost/-/npm/v1/user', {
      headers: registryAuthHeaders(caller),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      name: 'profile-reader',
      email: `user-${caller.id}@example.com`,
      tfa: false,
    });
  });

  it('points token creation and profile edits at the dashboard', async () => {
    const caller = await seedRegistryAuthToken(testEnv, 'mutation-attempt');
    const create = await exports.default.fetch('http://localhost/-/npm/v1/tokens', {
      method: 'POST',
      headers: { ...registryAuthHeaders(caller), 'Content-Type': 'application/json' },
      body: '{}',
    });
    const anonymous = await exports.default.fetch('http://localhost/-/npm/v1/user');

    expect(create.status).toBe(501);
    await expect(create.json()).resolves.toMatchObject({ code: 'E_DASHBOARD_ONLY' });
    expect(anonymous.status).toBe(401);
  });
});

/**
 * Returns the dashboard user that owns a seeded token.
 */
async function ownerOf(token: SeededRegistryToken): Promise<string> {
  const row = await testEnv.DB.prepare('SELECT owner_user_id FROM npm_tokens WHERE id = ?')
    .bind(token.id)
    .first<{ owner_user_id: string }>();
  return row?.owner_user_id ?? '';
}

/**
 * Changes the dashboard role of a seeded user.
 */
async function setRole(userId: string, role: 'admin' | 'member'): Promise<void> {
  await testEnv.DB.prepare('UPDATE users SET role = ? WHERE id = ?').bind(role, userId).run();
}

/**
 * Seeds a dashboard-style automation token for an existing owner.
 */
async function seedAutomationToken(
  name: string,
  ownerUserId: string,
  canPublish: 0 | 1 = 1,
): Promise<SeededRegistryToken> {
  const id = crypto.randomUUID();
  const secret = `fnt_${id.replaceAll('-', '')}`;
  const tokenId = `token-${id}`;
  await testEnv.DB.prepare(
    `
      INSERT INTO npm_tokens (id, name, token_prefix, token_hash, token_mask, owner_user_id, kind, can_publish)
      VALUES (?, ?, ?, ?, ?, ?, 'automation', ?)
    `,
  )
    .bind(
      tokenId,
      name,
      tokenPrefixForSecret(secret),
      await hashTokenSecret(secret),
      maskTokenSecret(secret),
      ownerUserId,
      canPublish,
    )
    .run();
  return { id: tokenId, secret };
}

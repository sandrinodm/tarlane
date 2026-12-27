import { hashTokenSecret, maskTokenSecret, tokenPrefixForSecret } from '@tarlane/credentials';
import { BackgroundWork } from '@tarlane/workers';
import { applyD1Migrations } from 'cloudflare:test';
import { Effect } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';

import { parseRequireAuth } from '../runtime/config.ts';
import { testEnv } from '../test/env.ts';
import { seedRegistryTokenOwner } from '../test/registry-auth.ts';
import { runRegistry } from '../test/run.ts';
import {
  authenticateRequest,
  authenticateToken,
  canPublishPackage,
  canReadPackage,
  isAdminToken,
} from './tokens.ts';

type SeededToken = {
  id: string;
  secret: string;
};

describe('token auth helpers', () => {
  beforeAll(async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  it('requires registry auth by default unless explicitly disabled', () => {
    expect(parseRequireAuth(undefined)).toBe(true);
    expect(parseRequireAuth('maybe')).toBe(true);
    expect(parseRequireAuth('true')).toBe(true);
    expect(parseRequireAuth('1')).toBe(true);
    expect(parseRequireAuth('yes')).toBe(true);
    expect(parseRequireAuth('on')).toBe(true);
    expect(parseRequireAuth('false')).toBe(false);
    expect(parseRequireAuth('0')).toBe(false);
    expect(parseRequireAuth('no')).toBe(false);
    expect(parseRequireAuth('off')).toBe(false);
  });

  it('authenticates active tokens', async () => {
    const active = await seedToken('active', 'admin');
    await expect(runRegistry(testEnv, authenticateToken(active.secret))).resolves.toMatchObject({
      id: active.id,
      name: 'active',
      kind: 'admin',
      readonly: 0,
    });

    await expect(
      runRegistry(
        testEnv,
        authenticateRequest(
          new Request('http://localhost/pkg', {
            headers: { Authorization: `Bearer ${active.secret}` },
          }),
        ),
      ),
    ).resolves.toMatchObject({ id: active.id });
  });

  it('treats admin tokens and automation tokens of dashboard admins as administrators', async () => {
    const bootstrap = await seedToken('admin-kind', 'admin', { ownerRole: 'member' });
    const adminOwned = await seedToken('admin-owned', 'automation');
    const memberOwned = await seedToken('member-owned', 'automation', { ownerRole: 'member' });
    const session = await seedToken('admin-session', 'oidc_session');

    expect(isAdminToken(await authenticateSeededToken(bootstrap))).toBe(true);
    expect(isAdminToken(await authenticateSeededToken(adminOwned))).toBe(true);
    expect(isAdminToken(await authenticateSeededToken(memberOwned))).toBe(false);
    expect(isAdminToken(await authenticateSeededToken(session))).toBe(false);

    await testEnv.DB.prepare(
      'UPDATE users SET role = ? WHERE id = (SELECT owner_user_id FROM npm_tokens WHERE id = ?)',
    )
      .bind('member', adminOwned.id)
      .run();
    expect(isAdminToken(await authenticateSeededToken(adminOwned))).toBe(false);
  });

  it('records last_used_at on authentication, at most once per five minutes', async () => {
    const seeded = await seedToken('last-used', 'automation');
    const request = () =>
      new Request('http://localhost/pkg', {
        headers: { Authorization: `Bearer ${seeded.secret}` },
      });
    const lastUsed = async () =>
      (
        await testEnv.DB.prepare('SELECT last_used_at FROM npm_tokens WHERE id = ?')
          .bind(seeded.id)
          .first<{ last_used_at: number | null }>()
      )?.last_used_at;
    expect(await lastUsed()).toBeNull();
    await runRegistry(testEnv, authenticateRequest(request()));
    const first = await lastUsed();
    expect(first).toBeGreaterThan(0);

    // A recent value is left alone; a stale one is refreshed.
    await runRegistry(testEnv, authenticateRequest(request()));
    expect(await lastUsed()).toBe(first);
    const stale = Math.floor(Date.now() / 1000) - 600;
    await testEnv.DB.prepare('UPDATE npm_tokens SET last_used_at = ? WHERE id = ?')
      .bind(stale, seeded.id)
      .run();
    await runRegistry(testEnv, authenticateRequest(request()));
    expect(await lastUsed()).toBeGreaterThan(stale);
  });

  it('hands the last_used_at write to background work when available', async () => {
    const seeded = await seedToken('last-used-background', 'automation');
    const pending: Array<Promise<unknown>> = [];
    const background = BackgroundWork.of({ waitUntil: (promise) => void pending.push(promise) });
    await runRegistry(
      testEnv,
      authenticateRequest(
        new Request('http://localhost/pkg', {
          headers: { Authorization: `Bearer ${seeded.secret}` },
        }),
      ).pipe(Effect.provideService(BackgroundWork, background)),
    );
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    const row = await testEnv.DB.prepare('SELECT last_used_at FROM npm_tokens WHERE id = ?')
      .bind(seeded.id)
      .first<{ last_used_at: number | null }>();
    expect(row?.last_used_at).toBeGreaterThan(0);
  });

  it('rejects invalid, expired, and revoked tokens', async () => {
    const expired = await seedToken('expired', 'admin', {
      expiresAt: Math.floor(Date.now() / 1000) - 10,
    });
    const revoked = await seedToken('revoked', 'admin', {
      revokedAt: Math.floor(Date.now() / 1000),
    });

    await expect(runRegistry(testEnv, authenticateToken('fnt_invalid'))).resolves.toBeNull();
    await expect(runRegistry(testEnv, authenticateToken(expired.secret))).resolves.toBeNull();
    await expect(runRegistry(testEnv, authenticateToken(revoked.secret))).resolves.toBeNull();
    await expect(
      runRegistry(testEnv, authenticateRequest(new Request('http://localhost/pkg'))),
    ).resolves.toBeNull();
  });

  it('rejects a presented token that only matches the stored prefix', async () => {
    const storedSecret = 'fnt_samepref_stored_secret';
    const presentedSecret = 'fnt_samepref_presented_secret';
    const tokenId = `token-prefix-collision-${crypto.randomUUID()}`;

    expect(tokenPrefixForSecret(storedSecret)).toBe(tokenPrefixForSecret(presentedSecret));

    const ownerUserId = await seedRegistryTokenOwner(testEnv, tokenId);
    await testEnv.DB.prepare(
      `
        INSERT INTO npm_tokens (
          id,
          name,
          token_prefix,
          token_hash,
          token_mask,
          owner_user_id,
          kind
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
    )
      .bind(
        tokenId,
        'prefix-collision',
        tokenPrefixForSecret(storedSecret),
        await hashTokenSecret(storedSecret),
        maskTokenSecret(storedSecret),
        ownerUserId,
        'automation',
      )
      .run();

    await expect(runRegistry(testEnv, authenticateToken(presentedSecret))).resolves.toBeNull();
  });

  it('allows admin reads for any package', async () => {
    const admin = await authenticateSeededToken(await seedToken('admin-read', 'admin'));
    await expect(runRegistry(testEnv, canReadPackage(admin, 'anything', null))).resolves.toBe(true);
    await expect(runRegistry(testEnv, canReadPackage(admin, '@scope/pkg', '@scope'))).resolves.toBe(
      true,
    );
  });

  it('allows automation tokens with package exact read grants to read that package only', async () => {
    const exact = await seedToken('exact-read', 'automation');
    await seedScope(exact.id, 'package', 'read', 'pkg-a');

    const exactToken = await authenticateSeededToken(exact);
    await expect(runRegistry(testEnv, canReadPackage(exactToken, 'pkg-a', null))).resolves.toBe(
      true,
    );
    await expect(runRegistry(testEnv, canReadPackage(exactToken, 'pkg-b', null))).resolves.toBe(
      false,
    );
  });

  it('allows automation tokens with scope read grants to read scoped packages', async () => {
    const scoped = await seedToken('scope-read', 'automation');
    await seedScope(scoped.id, 'scope', 'read', '@scope');

    const scopedToken = await authenticateSeededToken(scoped);
    await expect(
      runRegistry(testEnv, canReadPackage(scopedToken, '@scope/pkg', '@scope')),
    ).resolves.toBe(true);
    await expect(
      runRegistry(testEnv, canReadPackage(scopedToken, '@other/pkg', '@other')),
    ).resolves.toBe(false);
    await expect(runRegistry(testEnv, canReadPackage(scopedToken, 'pkg', null))).resolves.toBe(
      false,
    );
  });

  it('allows automation tokens with wildcard package read grants to read any package', async () => {
    const wildcard = await seedToken('wildcard-read', 'automation');
    await seedScope(wildcard.id, 'package', 'read', '*');

    const wildcardToken = await authenticateSeededToken(wildcard);
    await expect(
      runRegistry(testEnv, canReadPackage(wildcardToken, 'pkg-any', null)),
    ).resolves.toBe(true);
    await expect(
      runRegistry(testEnv, canReadPackage(wildcardToken, '@scope/pkg', '@scope')),
    ).resolves.toBe(true);
  });

  it('rejects automation tokens without a read grant', async () => {
    const deniedToken = await authenticateSeededToken(await seedToken('denied-read', 'automation'));
    await expect(runRegistry(testEnv, canReadPackage(deniedToken, 'pkg-a', null))).resolves.toBe(
      false,
    );
  });

  it('allows admin publishes when the token has publish capability', async () => {
    const admin = await authenticateSeededToken(await seedToken('admin-write', 'admin'));
    const publishDeniedAdmin = await authenticateSeededToken(
      await seedToken('publish-denied-admin-write', 'admin', { canPublish: 0 }),
    );

    await expect(runRegistry(testEnv, canPublishPackage(admin, 'pkg-a', null))).resolves.toBe(true);
    await expect(
      runRegistry(testEnv, canPublishPackage(publishDeniedAdmin, 'pkg-a', null)),
    ).resolves.toBe(false);
  });

  it('allows publish-only tokens to publish but not read', async () => {
    const publishOnly = await seedToken('publish-only', 'automation', {
      canRead: 0,
      canPublish: 1,
      readonly: 0,
    });
    await seedScope(publishOnly.id, 'package', 'publish', 'pkg-a');

    const token = await authenticateSeededToken(publishOnly);
    await expect(runRegistry(testEnv, canPublishPackage(token, 'pkg-a', null))).resolves.toBe(true);
    await expect(runRegistry(testEnv, canReadPackage(token, 'pkg-a', null))).resolves.toBe(false);
  });

  it('allows automation package, wildcard, and scope publish grants', async () => {
    const exact = await seedToken('publish-exact', 'automation');
    const wildcard = await seedToken('publish-wildcard', 'automation');
    const scoped = await seedToken('publish-scope', 'automation');

    await seedScope(exact.id, 'package', 'publish', 'pkg-a');
    await seedScope(wildcard.id, 'package', 'publish', '*');
    await seedScope(scoped.id, 'scope', 'publish', '@scope');

    await expect(
      runRegistry(testEnv, canPublishPackage(await authenticateSeededToken(exact), 'pkg-a', null)),
    ).resolves.toBe(true);
    await expect(
      runRegistry(testEnv, canPublishPackage(await authenticateSeededToken(exact), 'pkg-b', null)),
    ).resolves.toBe(false);
    await expect(
      runRegistry(
        testEnv,
        canPublishPackage(await authenticateSeededToken(wildcard), '@any/pkg', '@any'),
      ),
    ).resolves.toBe(true);
    await expect(
      runRegistry(
        testEnv,
        canPublishPackage(await authenticateSeededToken(scoped), '@scope/pkg', '@scope'),
      ),
    ).resolves.toBe(true);
    await expect(
      runRegistry(
        testEnv,
        canPublishPackage(await authenticateSeededToken(scoped), '@other/pkg', '@other'),
      ),
    ).resolves.toBe(false);
  });

  it('enforces IPv4 CIDR allow-lists during request authentication', async () => {
    const created = await seedToken('cidr-enforced', 'automation', {
      cidrWhitelistJson: JSON.stringify(['203.0.113.0/24']),
    });
    await expect(
      runRegistry(
        testEnv,
        authenticateRequest(
          new Request('http://localhost/pkg', {
            headers: {
              Authorization: `Bearer ${created.secret}`,
              'CF-Connecting-IP': '203.0.113.42',
            },
          }),
        ),
      ),
    ).resolves.toMatchObject({ id: created.id });
    await expect(
      runRegistry(
        testEnv,
        authenticateRequest(
          new Request('http://localhost/pkg', {
            headers: {
              Authorization: `Bearer ${created.secret}`,
              'CF-Connecting-IP': '198.51.100.42',
            },
          }),
        ),
      ),
    ).resolves.toBeNull();
    await expect(
      runRegistry(
        testEnv,
        authenticateRequest(
          new Request('http://localhost/pkg', {
            headers: {
              Authorization: `Bearer ${created.secret}`,
            },
          }),
        ),
      ),
    ).resolves.toBeNull();
  });

  it('denies tokens whose stored CIDR allow-list is malformed', async () => {
    await Promise.all(
      ['{"a":1}', '[1]', '["203.0.113.0/24","bogus"]'].map(async (cidrWhitelistJson, index) => {
        const created = await seedToken(`cidr-malformed-${index}`, 'automation', {
          cidrWhitelistJson,
        });
        await expect(
          runRegistry(
            testEnv,
            authenticateRequest(
              new Request('http://localhost/pkg', {
                headers: {
                  Authorization: `Bearer ${created.secret}`,
                  'CF-Connecting-IP': '203.0.113.42',
                },
              }),
            ),
          ),
        ).resolves.toBeNull();
      }),
    );
  });

  it('supports IPv6 CIDR allow-lists during request authentication', async () => {
    const created = await seedToken('cidr-enforced-ipv6', 'automation', {
      cidrWhitelistJson: JSON.stringify(['2001:db8::/32']),
    });
    await expect(
      runRegistry(
        testEnv,
        authenticateRequest(
          new Request('http://localhost/pkg', {
            headers: {
              Authorization: `Bearer ${created.secret}`,
              'CF-Connecting-IP': '2001:db8::1234',
            },
          }),
        ),
      ),
    ).resolves.toMatchObject({ id: created.id });
    await expect(
      runRegistry(
        testEnv,
        authenticateRequest(
          new Request('http://localhost/pkg', {
            headers: {
              Authorization: `Bearer ${created.secret}`,
              'CF-Connecting-IP': '2001:db9::1',
            },
          }),
        ),
      ),
    ).resolves.toBeNull();
  });
});

async function authenticateSeededToken(seededToken: SeededToken) {
  const token = await runRegistry(testEnv, authenticateToken(seededToken.secret));
  expect(token).not.toBeNull();

  return token!;
}

async function seedToken(
  label: string,
  kind: 'admin' | 'automation' | 'oidc_session',
  options: {
    expiresAt?: number;
    revokedAt?: number;
    readonly?: 0 | 1;
    canRead?: 0 | 1;
    canPublish?: 0 | 1;
    ownerRole?: 'admin' | 'member';
    secret?: string;
    cidrWhitelistJson?: string;
  } = {},
): Promise<SeededToken> {
  const id = `token-${label}-${crypto.randomUUID()}`;
  const secret = options.secret ?? `fnt_${crypto.randomUUID().replaceAll('-', '')}`;
  const ownerUserId = await seedRegistryTokenOwner(testEnv, id, options.ownerRole);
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
        readonly,
        can_read,
        can_publish,
        cidr_whitelist_json,
        expires_at,
        revoked_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
  )
    .bind(
      id,
      label,
      tokenPrefixForSecret(secret),
      await hashTokenSecret(secret),
      maskTokenSecret(secret),
      ownerUserId,
      kind,
      options.readonly ?? 0,
      options.canRead ?? 1,
      options.canPublish ?? (options.readonly === 1 ? 0 : 1),
      options.cidrWhitelistJson ?? '[]',
      options.expiresAt ?? null,
      options.revokedAt ?? null,
    )
    .run();

  return { id, secret };
}

async function seedScope(tokenId: string, entity: string, action: string, target: string) {
  await testEnv.DB.prepare(
    'INSERT INTO npm_token_scopes (token_id, entity, action, target) VALUES (?, ?, ?, ?)',
  )
    .bind(tokenId, entity, action, target)
    .run();
}

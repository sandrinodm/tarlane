import type { Schema } from 'effect';

import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

import { testEnv } from '../test/env.ts';
import {
  get,
  headers,
  publishDocument,
  put,
  seedOrganization,
  seedToken,
} from '../test/npm-fixtures.ts';
import { fetchWithRegistryAuthDisabled } from '../test/registry-auth.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

/**
 * Publishes a package and makes it private.
 */
async function publishPrivate(admin: string, packageName: string, keyword: string): Promise<void> {
  const document = publishDocument(packageName, '1.0.0', { description: keyword });
  expect((await put(admin, packageName, document)).status).toBe(200);
  const access = await fetchWithRegistryAuthDisabled(testEnv, `/-/package/${packageName}/access`, {
    method: 'POST',
    headers: headers(admin),
    body: JSON.stringify({ access: 'private' }),
  });
  expect(access.status).toBe(200);
}

describe('readable visibility for a token with many read scopes', () => {
  it('serves search, /_changes and /-/all to a token holding 150 read scopes', async () => {
    const admin = await seedToken('visibility-many-admin');
    const keyword = `manyscopes${crypto.randomUUID().replaceAll('-', '')}`;
    const granted = `many-granted-${crypto.randomUUID()}`;
    const hidden = `many-hidden-${crypto.randomUUID()}`;
    await publishPrivate(admin, granted, keyword);
    await publishPrivate(admin, hidden, keyword);

    const scopes: Array<[string, string]> = Array.from(
      { length: 150 },
      (_unused, index): [string, string] => ['read', `unrelated-${index}-${crypto.randomUUID()}`],
    );
    scopes.push(['read', granted]);
    const token = await seedToken('visibility-many-reader', { kind: 'automation', scopes });
    expect(scopes.length).toBeGreaterThan(150);

    const search = await get(token, `/-/v1/search?text=${keyword}&size=20`);
    const changes = await get(token, '/_changes?since=0&limit=1000');
    const all = await get(token, '/-/all');

    expect(search.status).toBe(200);
    const found = (
      await search.json<{ objects: Array<{ package: { name: string } }> }>()
    ).objects.map((object) => object.package.name);
    expect(found).toContain(granted);
    expect(found).not.toContain(hidden);

    expect(changes.status).toBe(200);
    const changeText = await changes.text();
    expect(changeText).toContain(granted);
    expect(changeText).not.toContain(hidden);

    expect(all.status).toBe(200);
    const allBody = await all.json<Schema.JsonObject>();
    expect(allBody[granted]).toBeDefined();
    expect(allBody[hidden]).toBeUndefined();
  });

  it('honors scope-wide and wildcard package grants through the token scope table', async () => {
    const admin = await seedToken('visibility-wildcard-admin');
    const keyword = `wild${crypto.randomUUID().replaceAll('-', '')}`;
    const privateName = `wild-private-${crypto.randomUUID()}`;
    await publishPrivate(admin, privateName, keyword);

    const wildcard = await seedToken('visibility-wildcard', {
      kind: 'automation',
      scopes: [['read', '*']],
    });
    const none = await seedToken('visibility-none', {
      kind: 'automation',
      scopes: [['read', 'other']],
    });

    const seen = async (token: string) =>
      (
        await (
          await get(token, `/-/v1/search?text=${keyword}&size=20`)
        ).json<{
          objects: Array<{ package: { name: string } }>;
        }>()
      ).objects.map((object) => object.package.name);
    expect(await seen(wildcard)).toContain(privateName);
    expect(await seen(none)).not.toContain(privateName);

    const scopeName = `@wild${crypto.randomUUID().slice(0, 8)}`;
    const scopedPrivate = `${scopeName}/private`;
    const otherScopePrivate = `@other${crypto.randomUUID().slice(0, 8)}/private`;
    await seedOrganization(scopeName);
    await seedOrganization(otherScopePrivate.split('/')[0]!);
    await publishPrivate(admin, scopedPrivate, keyword);
    await publishPrivate(admin, otherScopePrivate, keyword);
    const scopeReaderName = `visibility-scope-${crypto.randomUUID()}`;
    const scopeReader = await seedToken(scopeReaderName, { kind: 'automation' });
    await seedEntityScope(scopeReaderName, 'scope', 'read', scopeName);

    const scopeSeen = await seen(scopeReader);
    expect(scopeSeen).toContain(scopedPrivate);
    expect(scopeSeen).not.toContain(otherScopePrivate);
    expect(scopeSeen).not.toContain(privateName);
    expect(await seen(wildcard)).toEqual(
      expect.arrayContaining([scopedPrivate, otherScopePrivate]),
    );
    expect(await seen(none)).not.toContain(scopedPrivate);

    const allForScope = await (await get(scopeReader, '/-/all')).json<Schema.JsonObject>();
    expect(allForScope[scopedPrivate]).toBeDefined();
    expect(allForScope[otherScopePrivate]).toBeUndefined();
  });
});

describe('purged packages in /_changes', () => {
  it('shows a purge to a token holding a read:* grant and hides it from narrower tokens', async () => {
    const purged = `purged-${crypto.randomUUID()}`;
    await testEnv.DB.prepare(
      'INSERT INTO npm_package_changes (package_name, metadata_rev, deleted) VALUES (?, ?, 1)',
    )
      .bind(purged, '3-purged')
      .run();

    const wildcard = await seedToken('visibility-purge-wildcard', {
      kind: 'automation',
      scopes: [['read', '*']],
    });
    const named = await seedToken('visibility-purge-named', {
      kind: 'automation',
      scopes: [['read', purged]],
    });
    const admin = await seedToken('visibility-purge-admin');

    expect(await deletedChangeIds(wildcard)).toContain(purged);
    expect(await deletedChangeIds(admin)).toContain(purged);
    expect(await deletedChangeIds(named)).not.toContain(purged);
    expect(await deletedChangeIds(null)).not.toContain(purged);
  });

  it('hides private packages and purged entries when token.can_read is 0', async () => {
    const admin = await seedToken('visibility-noread-admin');
    const keyword = `noread${crypto.randomUUID().replaceAll('-', '')}`;
    const privateName = `noread-private-${crypto.randomUUID()}`;
    const purged = `noread-purged-${crypto.randomUUID()}`;
    await publishPrivate(admin, privateName, keyword);
    await testEnv.DB.prepare(
      'INSERT INTO npm_package_changes (package_name, metadata_rev, deleted) VALUES (?, ?, 1)',
    )
      .bind(purged, '1-purged')
      .run();

    const adminNoRead = await seedToken('visibility-admin-noread');
    const wildcardNoRead = await seedToken('visibility-wild-noread', {
      kind: 'automation',
      scopes: [
        ['read', '*'],
        ['read', privateName],
      ],
    });
    await testEnv.DB.prepare('UPDATE npm_tokens SET can_read = 0 WHERE name IN (?, ?)')
      .bind('visibility-admin-noread', 'visibility-wild-noread')
      .run();

    await Promise.all(
      [adminNoRead, wildcardNoRead].map(async (token) => {
        const [search, purgedIds, changesRes, allRes] = await Promise.all([
          get(token, `/-/v1/search?text=${keyword}&size=20`),
          deletedChangeIds(token),
          get(token, '/_changes?since=0&limit=1000'),
          get(token, '/-/all'),
        ]);
        expect(search.status).toBe(200);
        const [searchBody, changesText, allBody] = await Promise.all([
          search.json<{ objects: Array<{ package: { name: string } }> }>(),
          changesRes.text(),
          allRes.json<Schema.JsonObject>(),
        ]);
        expect(searchBody.objects.map((object) => object.package.name)).not.toContain(privateName);
        expect(purgedIds).not.toContain(purged);
        expect(changesText).not.toContain(privateName);
        expect(allBody[privateName]).toBeUndefined();
      }),
    );
  });
});

/**
 * Fetches `/_changes` as a token or anonymously and returns the deleted package ids.
 */
async function deletedChangeIds(token: string | null): Promise<Array<string>> {
  const path = '/_changes?since=0&limit=1000';
  const response =
    token === null ? await fetchWithRegistryAuthDisabled(testEnv, path) : await get(token, path);
  expect(response.status).toBe(200);
  const body = await response.json<{ results: Array<{ id: string; deleted?: true }> }>();
  return body.results.filter((row) => row.deleted === true).map((row) => row.id);
}

/**
 * Grants a seeded token a scope row with an explicit entity (`seedScopes` only writes `package`).
 */
async function seedEntityScope(
  tokenName: string,
  entity: string,
  action: string,
  target: string,
): Promise<void> {
  const row = await testEnv.DB.prepare('SELECT id FROM npm_tokens WHERE name = ?')
    .bind(tokenName)
    .first<{ id: string }>();
  expect(row).not.toBeNull();
  await testEnv.DB.prepare(
    'INSERT INTO npm_token_scopes (token_id, entity, action, target) VALUES (?, ?, ?, ?)',
  )
    .bind(row!.id, entity, action, target)
    .run();
}

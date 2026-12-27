import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

import { testEnv } from '../../test/env.ts';
import { get, headers, publishDocument, put, seedToken } from '../../test/npm-fixtures.ts';
import { fetchWithRegistryAuthDisabled } from '../../test/registry-auth.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe('digit-leading prerelease versions', () => {
  it('publishes 1.0.0-0a, lists it in the packument, and accepts dist-tag add', async () => {
    const token = await seedToken('semver-compat');
    const packageName = `semver-compat-${crypto.randomUUID()}`;
    const published = await put(
      token,
      packageName,
      publishDocument(packageName, '1.0.0-0a', { tag: 'next' }),
    );
    const packument = await get(token, `/${encodeURIComponent(packageName)}`);
    const tagPath = `/-/package/${encodeURIComponent(packageName)}/dist-tags/canary`;
    const tagged = await fetchWithRegistryAuthDisabled(testEnv, tagPath, {
      method: 'PUT',
      headers: headers(token),
      body: JSON.stringify('1.0.0-0a'),
    });
    const tags = await get(token, `/-/package/${encodeURIComponent(packageName)}/dist-tags`);

    expect(published.status).toBe(200);
    await expect(packument.json()).resolves.toMatchObject({
      versions: { '1.0.0-0a': { version: '1.0.0-0a' } },
    });
    expect(tagged.status).toBe(200);
    await expect(tags.json()).resolves.toMatchObject({ canary: '1.0.0-0a', next: '1.0.0-0a' });
  });

  it('rejects versions node-semver considers invalid', async () => {
    const token = await seedToken('semver-compat-invalid');
    const packageName = `semver-compat-bad-${crypto.randomUUID()}`;
    const response = await put(
      token,
      packageName,
      publishDocument(packageName, '99999999999999999999.0.0'),
    );
    expect(response.status).toBe(400);
  });
});

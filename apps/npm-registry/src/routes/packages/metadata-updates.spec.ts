import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

import { fixtureArchive } from '../../test/archive.ts';
import { testEnv } from '../../test/env.ts';
import {
  get,
  headers,
  publishDocument,
  put,
  seedScopes,
  seedToken,
  withTarball,
} from '../../test/npm-fixtures.ts';
import { fetchWithRegistryAuthDisabled } from '../../test/registry-auth.ts';

/**
 * Versions whose manifests are accepted one by one but exceed 2 MiB together.
 */
const VERSIONS = ['1.0.0', '1.1.0', '1.2.0', '1.3.0', '1.4.0'];

/**
 * Size of the padding in each large manifest.
 */
const MANIFEST_PADDING = 540_000;

/**
 * The part of a packument these tests change and send back.
 */
type Packument = {
  _rev: string;
  'dist-tags': Record<string, string>;
  versions: Record<string, { deprecated?: string; notes?: string }>;
};

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

/**
 * Publishes the large versions and returns the packument an npm client would download.
 */
async function publishLargePackage(token: string, name: string): Promise<Packument> {
  await VERSIONS.reduce(async (previous, version) => {
    await previous;
    const document = publishDocument(name, version);
    const manifest = document.versions[version];
    const published = await fetchWithRegistryAuthDisabled(testEnv, `/${name}`, {
      method: 'PUT',
      headers: headers(token),
      body: JSON.stringify({
        ...document,
        versions: { [version]: { ...manifest, notes: 'x'.repeat(MANIFEST_PADDING) } },
      }),
    });
    expect(published.status).toBe(200);
  }, Promise.resolve());
  return readPackument(token, name);
}

/**
 * Reads the packument the way `npm deprecate` and `npm unpublish` do before writing it back.
 */
async function readPackument(token: string, name: string): Promise<Packument> {
  const response = await get(token, `/${name}?write=true`);
  expect(response.status).toBe(200);
  return response.json<Packument>();
}

/**
 * Sends a packument back to a management route.
 */
function send(
  token: string,
  path: string,
  body: unknown,
  overrides: Partial<typeof testEnv> = {},
): Promise<Response> {
  return fetchWithRegistryAuthDisabled({ ...testEnv, ...overrides }, path, {
    method: 'PUT',
    headers: headers(token),
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

/**
 * Reads what the denied publish events of a package recorded.
 */
async function denials(name: string): Promise<Array<{ reason: string; action: string }>> {
  const { results } = await testEnv.DB.prepare(
    `SELECT json_extract(payload_json, '$.reason') AS reason, json_extract(payload_json, '$.action') AS action
     FROM audit_logs WHERE event_type = 'npm.package.publish.denied' AND target_id = ?`,
  )
    .bind(name)
    .all<{ reason: string; action: string }>();
  return results;
}

describe('metadata updates of large packages', () => {
  it('deprecates and then unpublishes one version of a package over 2 MiB', async () => {
    const token = await seedToken('large-metadata');
    const name = `large-metadata-${crypto.randomUUID()}`;
    const packument = await publishLargePackage(token, name);
    expect(JSON.stringify(packument).length).toBeGreaterThan(5 * MANIFEST_PADDING);

    // The first and last versions are read before and after the manifests outgrow the budget.
    const deprecated = await send(token, `/${name}`, {
      ...packument,
      versions: {
        ...packument.versions,
        '1.0.0': { ...packument.versions['1.0.0'], deprecated: 'use 1.4' },
        '1.4.0': { ...packument.versions['1.4.0'], deprecated: 'use 2' },
      },
    });
    expect(deprecated.status).toBe(200);

    const updated = await readPackument(token, name);
    expect(
      Object.entries(updated.versions).map(([version, manifest]) => [version, manifest.deprecated]),
    ).toEqual([
      ['1.0.0', 'use 1.4'],
      ['1.1.0', undefined],
      ['1.2.0', undefined],
      ['1.3.0', undefined],
      ['1.4.0', 'use 2'],
    ]);
    // The stored manifests are the source of truth, not the reduced document.
    expect(updated.versions['1.4.0']?.notes).toHaveLength(MANIFEST_PADDING);

    const { '1.4.0': removed, ...kept } = updated.versions;
    expect(removed).toBeDefined();
    const unpublished = await send(token, `/${name}/-rev/${updated._rev}`, {
      ...updated,
      'dist-tags': { latest: '1.2.0' },
      versions: kept,
    });
    expect(unpublished.status).toBe(200);

    const remaining = await readPackument(token, name);
    expect(Object.keys(remaining.versions)).toEqual(VERSIONS.slice(0, -1));
    expect(remaining['dist-tags'].latest).toBe('1.2.0');
    expect(remaining.versions['1.0.0']?.deprecated).toBe('use 1.4');
  });

  it('keeps the configured body cap and JSON syntax checks for large documents', async () => {
    const token = await seedToken('large-metadata-limits');
    const name = `large-limits-${crypto.randomUUID()}`;
    await put(token, name, publishDocument(name, '1.0.0'));
    const { _rev } = await readPackument(token, name);
    const padding = 'x'.repeat(2 * 1024 * 1024);
    const document = (tail: string) =>
      `{"name":"${name}","versions":{"1.0.0":{"notes":"${padding}","deprecated":"old","last":${tail}}}}`;

    await Promise.all(
      [`/${name}`, `/${name}/-rev/${_rev}`].map(async (path) => {
        const capped = await send(token, path, document('1'), { MAX_JSON_BODY_BYTES: '1048576' });
        expect(capped.status).toBe(413);
        const malformed = await send(token, path, document('tru'));
        expect(malformed.status).toBe(400);
        await expect(malformed.json()).resolves.toMatchObject({ code: 'E_PUBLISH_INVALID' });
        // Only version manifests may exceed the metadata budget.
        const outside = await send(token, path, { name, versions: {}, pad: `${padding}x` });
        expect(outside.status).toBe(413);
      }),
    );

    const unchanged = await readPackument(token, name);
    expect(unchanged.versions['1.0.0']?.deprecated).toBeUndefined();
  });

  it('still refuses a publish whose own manifest exceeds the metadata budget', async () => {
    const token = await seedToken('large-manifest-publish');
    const name = `large-manifest-${crypto.randomUUID()}`;
    const { _attachments, ...metadata } = publishDocument(name, '1.0.0');
    const versions = {
      '1.0.0': { ...metadata.versions['1.0.0'], notes: 'x'.repeat(2 * 1024 * 1024) },
    };
    const responses = await Promise.all(
      [
        { ...metadata, versions, _attachments },
        { _attachments, ...metadata, versions },
      ].map((document) => send(token, `/${name}`, document)),
    );
    expect(responses.map((response) => response.status)).toEqual([413, 413]);

    expect((await get(token, `/${name}`)).status).toBe(404);
  });

  it('refuses attachments on the unpublish route', async () => {
    const token = await seedToken('unpublish-attachment');
    const name = `unpublish-attachment-${crypto.randomUUID()}`;
    await put(token, name, publishDocument(name, '1.0.0'));
    const { _rev } = await readPackument(token, name);
    const response = await send(token, `/${name}/-rev/${_rev}`, publishDocument(name, '1.0.0'));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      reason: 'unpublish documents cannot carry attachments',
    });
  });
});

describe('publishes blocked by the package policy', () => {
  it('answers 403 and audits one denial whatever the tarball size', async () => {
    const admin = await seedToken('policy-large-admin');
    const automation = await seedToken('policy-large-automation', { kind: 'automation' });
    const name = `policy-large-${crypto.randomUUID()}`;
    await put(admin, name, publishDocument(name, '1.0.0'));
    await seedScopes(automation, [['publish', name]]);
    const setPolicy = (automationTokenOverrides: boolean) =>
      fetchWithRegistryAuthDisabled(testEnv, `/-/package/${name}/access`, {
        method: 'POST',
        headers: headers(admin),
        body: JSON.stringify({
          publish_requires_tfa: true,
          automation_token_overrides_tfa: automationTokenOverrides,
        }),
      });
    expect((await setPolicy(false)).status).toBe(200);

    const small = publishDocument(name, '1.1.0');
    const large = withTarball(
      small,
      fixtureArchive(
        {
          'package.json': JSON.stringify({ name, version: '1.1.0' }),
          'data.txt': 'x'.repeat(2 * 1024 * 1024),
        },
        0,
      ),
    );
    const expected = {
      reason: 'publish_policy_requires_trusted_publishing',
      action: 'publish',
    };

    const blockedLarge = await put(admin, name, large);
    expect(blockedLarge.status).toBe(403);
    await expect(blockedLarge.json()).resolves.toMatchObject({
      error: expect.stringContaining('trusted publishing'),
    });
    await expect(denials(name)).resolves.toMatchObject([expected]);

    expect((await put(admin, name, small)).status).toBe(403);
    await expect(denials(name)).resolves.toMatchObject([expected, expected]);

    // Managing the package stays possible under the policy, and the same archive publishes once
    // the policy allows the token.
    const deprecated = await send(admin, `/${name}`, {
      name,
      versions: { '1.0.0': { deprecated: 'use 1.1' } },
      _attachments: {},
    });
    expect(deprecated.status).toBe(200);
    expect((await setPolicy(true)).status).toBe(200);
    expect((await put(automation, name, large)).status).toBe(200);
    await expect(denials(name)).resolves.toHaveLength(2);
  });
});

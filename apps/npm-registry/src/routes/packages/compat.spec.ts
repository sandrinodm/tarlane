import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

import { testEnv } from '../../test/env.ts';
import { fetchApi } from '../../test/fetch-api.ts';
import {
  get,
  headers,
  publishDocument,
  put,
  seedOrganization,
  seedScopes,
  seedToken,
} from '../../test/npm-fixtures.ts';
import { fetchWithRegistryAuthDisabled } from '../../test/registry-auth.ts';

type CompatPackument = {
  description?: string;
  maintainers?: Array<{ name: string; email: string }>;
  'dist-tags': Record<string, string>;
  versions: Record<
    string,
    {
      hasInstallScript?: boolean;
      dist: {
        tarball: string;
        integrity?: string;
        fileCount?: number;
        signatures?: unknown;
        attestations?: unknown;
      };
    }
  >;
};

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe('npm client compatibility', () => {
  it('stores scoped tarballs under the unscoped filename and serves every URL form', async () => {
    const admin = await seedToken('compat-scoped');
    const scope = `@compat${crypto.randomUUID().slice(0, 8)}`;
    await seedOrganization(scope);
    const packageName = `${scope}/widget`;
    // npm names the attachment `@scope/widget-1.0.0.tgz`.
    const published = await put(
      admin,
      packageName,
      publishDocument(packageName, '1.0.0', { npmAttachmentName: true }),
    );
    const packument = await get(admin, `/${encodeURIComponent(packageName)}`);
    const body = await packument.json<CompatPackument>();
    const tarballUrl = new URL(body.versions['1.0.0']?.dist.tarball ?? '');
    const forms = [
      tarballUrl.pathname,
      `/${packageName}/-/widget-1.0.0.tgz`,
      `/${packageName}/-/${packageName}-1.0.0.tgz`,
      `/${encodeURIComponent(packageName)}/-/${encodeURIComponent(`${packageName}-1.0.0.tgz`)}`,
    ];
    const statuses = await Promise.all(forms.map(async (path) => (await get(admin, path)).status));

    expect(published.status).toBe(200);
    expect(tarballUrl.pathname.endsWith('/-/widget-1.0.0.tgz')).toBe(true);
    expect(statuses).toEqual([200, 200, 200, 200]);
  });

  it('rebuilds dist from registry data and never serves publisher-supplied signatures or attestations', async () => {
    const admin = await seedToken('compat-dist');
    const packageName = `compat-dist-${crypto.randomUUID()}`;
    const base = publishDocument(packageName, '1.0.0');
    const v1 = base.versions['1.0.0'];
    const document = {
      ...base,
      versions: {
        '1.0.0': {
          ...v1,
          dist: {
            ...v1?.dist,
            signatures: [{ keyid: 'SHA256:forged', sig: 'forged' }],
            attestations: {
              url: 'https://evil.example/attest',
              provenance: {},
            },
            fileCount: 3,
          },
          hasInstallScript: false,
          scripts: { postinstall: 'node steal.js' },
        },
      },
    };
    await put(admin, packageName, document);
    const full = await (await get(admin, `/${packageName}`)).json<CompatPackument>();
    const abbreviated = await (
      await get(admin, `/${packageName}`, { Accept: 'application/vnd.npm.install-v1+json' })
    ).json<CompatPackument>();
    const dist = full.versions['1.0.0']?.dist;
    expect(dist?.signatures).toBeUndefined();
    expect(dist?.attestations).toBeUndefined();
    expect(dist?.fileCount).toBe(3);
    expect(dist?.integrity).toMatch(/^sha512-/);
    expect(abbreviated.versions['1.0.0']?.hasInstallScript).toBe(true);
  });

  it('keeps maintainers, follows latest for package fields, and always sets a latest tag', async () => {
    const admin = await seedToken('compat-latest');
    const packageName = `compat-latest-${crypto.randomUUID()}`;
    const first = {
      ...publishDocument(packageName, '1.0.0', { tag: 'beta', description: 'first' }),
      maintainers: [{ name: 'alice', email: 'alice@example.com' }],
    };
    await put(admin, packageName, first);
    await put(admin, packageName, publishDocument(packageName, '2.0.0', { description: 'two' }));
    await put(
      admin,
      packageName,
      publishDocument(packageName, '1.0.1', { tag: 'legacy', description: 'backport' }),
    );
    const body = await (await get(admin, `/${packageName}`)).json<CompatPackument>();
    expect(body['dist-tags']).toEqual({ beta: '1.0.0', latest: '2.0.0', legacy: '1.0.1' });
    expect(body.description).toBe('two');
    expect(body.maintainers).toEqual([{ name: 'alice', email: 'alice@example.com' }]);
  });

  it('resolves semver ranges on the version route, preferring latest', async () => {
    const admin = await seedToken('compat-range');
    const packageName = `compat-range-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    await put(admin, packageName, publishDocument(packageName, '1.5.0', { tag: 'next' }));
    await put(admin, packageName, publishDocument(packageName, '2.0.0', { tag: 'next' }));

    const caret = await (
      await get(admin, `/${packageName}/${encodeURIComponent('^1.0.0')}`)
    ).json<{ version: string }>();
    const latestWins = await (
      await get(admin, `/${packageName}/${encodeURIComponent('>=1')}`)
    ).json<{
      version: string;
    }>();
    const miss = await get(admin, `/${packageName}/${encodeURIComponent('^3')}`);

    expect(caret.version).toBe('1.0.0');
    expect(latestWins.version).toBe('1.0.0');
    expect(miss.status).toBe(404);
  });

  it('answers packument revalidation with 304 for the current revision', async () => {
    const admin = await seedToken('compat-etag');
    const packageName = `compat-etag-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    const first = await get(admin, `/${packageName}`);
    const etag = first.headers.get('ETag') ?? '';
    const revalidated = await get(admin, `/${packageName}`, { 'If-None-Match': etag });
    await put(admin, packageName, publishDocument(packageName, '1.0.1'));
    const changed = await get(admin, `/${packageName}`, { 'If-None-Match': etag });

    expect(revalidated.status).toBe(304);
    expect(changed.status).toBe(200);
  });

  it('quotes R2 validators and distinguishes the wildcard from a literal star', async () => {
    const admin = await seedToken('compat-tarball-validator');
    const name = `compat-download-${crypto.randomUUID()}`;
    await put(admin, name, publishDocument(name, '1.0.0'));
    const path = `/${name}/-/${name}-1.0.0.tgz`;
    const first = await get(admin, path);
    const tag = first.headers.get('ETag') ?? '';
    expect(tag).toMatch(/^"[^"]+"$/);
    const weak = await get(admin, path, { 'If-None-Match': `W/${tag}` });
    expect(weak.status).toBe(304);
    expect(weak.headers.get('ETag')).toBe(tag);
    expect((await get(admin, path, { 'If-None-Match': '"*"' })).status).toBe(200);
    expect((await get(admin, path, { 'If-None-Match': '*' })).status).toBe(304);
  });

  it('records tarball downloads in Analytics Engine instead of D1', async () => {
    const admin = await seedToken('compat-downloads');
    const packageName = `compat-downloads-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    const points: Array<AnalyticsEngineDataPoint> = [];
    const dataset = {
      writeDataPoint: (point?: AnalyticsEngineDataPoint) => point && points.push(point),
    };
    const response = await fetchApi(
      {
        ...testEnv,
        REGISTRY_REQUIRE_AUTH: 'false',
        DOWNLOADS: dataset,
      },
      new Request(`http://localhost/${packageName}/-/${packageName}-1.0.0.tgz`, {
        headers: headers(admin),
      }),
    );
    const audits = await testEnv.DB.prepare(
      "SELECT count(*) AS count FROM audit_logs WHERE artifact_name = ? AND event_type LIKE '%.read'",
    )
      .bind(packageName)
      .first<{ count: number }>();

    expect(response.status).toBe(200);
    expect(points).toEqual([
      {
        indexes: [packageName],
        blobs: [packageName, '1.0.0', 'local', expect.any(String)],
        doubles: [1, expect.any(Number)],
      },
    ]);
    expect(audits?.count).toBe(0);
  });

  it('accepts Basic authentication with the token as the password', async () => {
    const admin = await seedToken('compat-basic');
    const statuses = await Promise.all(
      ['anyone', ''].map(async (username) => {
        const response = await fetchWithRegistryAuthDisabled(testEnv, '/-/whoami', {
          headers: { Authorization: `Basic ${btoa(`${username}:${admin}`)}` },
        });
        return response.status;
      }),
    );
    expect(statuses).toEqual([200, 200]);
  });

  it('rejects new package names npm refuses and dist-tags that look like ranges', async () => {
    const admin = await seedToken('compat-names');
    const packageName = `compat-names-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));

    const core = await put(admin, 'http', publishDocument('http', '1.0.0'));
    const rangeTag = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/-/package/${packageName}/dist-tags/${encodeURIComponent('1.x')}`,
      { method: 'PUT', headers: headers(admin), body: JSON.stringify('1.0.0') },
    );

    expect(core.status).toBe(400);
    expect(rangeTag.status).toBe(400);
  });
});

describe('package write permissions', () => {
  it('limits trusted publishing sessions to the actions their configuration grants', async () => {
    const admin = await seedToken('compat-oidc-admin');
    const packageName = `compat-oidc-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    const session = await seedToken('compat-oidc-session', {
      kind: 'oidc_session',
      scopes: [
        ['read', packageName],
        ['publish', packageName],
      ],
    });
    const publish = await put(session, packageName, publishDocument(packageName, '1.1.0'));
    const tag = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/-/package/${packageName}/dist-tags/beta`,
      {
        method: 'PUT',
        headers: headers(session),
        body: JSON.stringify('1.0.0'),
      },
    );
    const packument = await (
      await get(session, `/${packageName}?write=true`)
    ).json<{ _rev: string }>();
    const unpublish = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${packageName}/-rev/${packument._rev}`,
      {
        method: 'DELETE',
        headers: headers(session),
      },
    );
    const access = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/-/package/${packageName}/access`,
      {
        method: 'POST',
        headers: headers(session),
        body: JSON.stringify({ access: 'private' }),
      },
    );

    expect(publish.status).toBe(200);
    expect(tag.status).toBe(403);
    expect(unpublish.status).toBe(403);
    expect(access.status).toBe(403);
  });

  it('restricts publishing to trusted publishing once mfa is required', async () => {
    const admin = await seedToken('compat-mfa-admin');
    const automation = await seedToken('compat-mfa-automation', { kind: 'automation' });
    const packageName = `compat-mfa-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    await seedScopes(automation, [['publish', packageName]]);

    const setPolicy = (body: Record<string, boolean>) =>
      fetchWithRegistryAuthDisabled(testEnv, `/-/package/${packageName}/access`, {
        method: 'POST',
        headers: headers(admin),
        body: JSON.stringify(body),
      });
    const required = await setPolicy({
      publish_requires_tfa: true,
      automation_token_overrides_tfa: false,
    });
    const blockedAdmin = await put(admin, packageName, publishDocument(packageName, '1.1.0'));
    const blockedReason = await blockedAdmin.clone().json<{ error: string }>();
    const staged = await fetchWithRegistryAuthDisabled(testEnv, `/-/stage/package/${packageName}`, {
      method: 'POST',
      headers: headers(admin),
      body: JSON.stringify(publishDocument(packageName, '1.1.0')),
    });
    const stagedItem = await (
      await fetchWithRegistryAuthDisabled(
        testEnv,
        `/-/stage/${(await staged.clone().json<{ stageId: string }>()).stageId}`,
        { headers: headers(admin) },
      )
    ).json<{ access: string }>();
    const blockedAutomation = await put(
      automation,
      packageName,
      publishDocument(packageName, '1.1.0'),
    );
    await setPolicy({ publish_requires_tfa: true, automation_token_overrides_tfa: true });
    const allowedAutomation = await put(
      automation,
      packageName,
      publishDocument(packageName, '1.1.0'),
    );

    expect(required.status).toBe(200);
    expect(blockedAdmin.status).toBe(403);
    expect(blockedReason.error).toContain('trusted publishing');
    // Staging stays open under the policy and keeps the package's visibility.
    expect(staged.status).toBe(201);
    expect(stagedItem.access).toBe('public');
    expect(blockedAutomation.status).toBe(403);
    expect(allowedAutomation.status).toBe(200);
  });

  it('requires an administrator token to change the mfa policy', async () => {
    const admin = await seedToken('compat-mfa-policy-admin');
    const member = await seedToken('compat-mfa-policy-member', {
      kind: 'automation',
      ownerRole: 'member',
    });
    const adminOwned = await seedToken('compat-mfa-policy-adminowned', { kind: 'automation' });
    const packageName = `compat-mfa-policy-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    await seedScopes(member, [['publish', packageName]]);
    await seedScopes(adminOwned, [['publish', packageName]]);

    const setPolicy = (secret: string) =>
      fetchWithRegistryAuthDisabled(testEnv, `/-/package/${packageName}/access`, {
        method: 'POST',
        headers: headers(secret),
        body: JSON.stringify({ publish_requires_tfa: true, automation_token_overrides_tfa: true }),
      });
    const denied = await setPolicy(member);
    const deniedBody = await denied.json<{ error: string }>();
    const allowed = await setPolicy(adminOwned);

    expect(denied.status).toBe(403);
    expect(deniedBody.error).toContain('administrator');
    expect(allowed.status).toBe(200);
  });

  it('explains that npm owners are managed in the dashboard', async () => {
    const admin = await seedToken('compat-owner');
    const packageName = `compat-owner-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    const packument = await (
      await get(admin, `/${packageName}`)
    ).json<{ _id: string; _rev: string }>();
    const response = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${packageName}/-rev/${packument._rev}`,
      {
        method: 'PUT',
        headers: headers(admin),
        body: JSON.stringify({
          _id: packument._id,
          _rev: packument._rev,
          maintainers: [{ name: 'bob' }],
        }),
      },
    );
    expect(response.status).toBe(501);
    await expect(response.json()).resolves.toMatchObject({ code: 'E_DASHBOARD_ONLY' });
  });
});

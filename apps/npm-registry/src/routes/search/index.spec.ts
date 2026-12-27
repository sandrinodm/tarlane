import { hashTokenSecret, maskTokenSecret, tokenPrefixForSecret } from '@tarlane/credentials';
import { applyD1Migrations } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';

import { packageArchive } from '../../test/archive.ts';
import { testEnv } from '../../test/env.ts';
import {
  fetchWithRegistryAuthDisabled,
  fetchWithRegistryAuthRequired,
  seedRegistryTokenOwner,
} from '../../test/registry-auth.ts';

type TokenScopeSeed = {
  entity: 'package' | 'scope';
  action: 'read' | 'publish';
  target: string;
};

type SearchObjectBody = {
  updated?: string;
  package: {
    name: string;
    version?: string;
    publisher?: { username: string; email: string };
    maintainers?: Array<{ username: string; email: string }>;
  };
};

type SearchResponseBody = {
  objects: Array<SearchObjectBody>;
  total: number;
};

async function searchPackageNames(text: string): Promise<Array<string>> {
  const response = await fetchWithRegistryAuthDisabled(
    testEnv,
    `/-/v1/search?text=${encodeURIComponent(text)}`,
  );
  const body = await response.json<SearchResponseBody>();
  return body.objects.map((item) => item.package.name);
}

async function runBatchChunks(
  statements: ReadonlyArray<D1PreparedStatement>,
  chunkSize: number,
  offset = 0,
): Promise<void> {
  if (offset >= statements.length) {
    return;
  }

  await testEnv.DB.batch(statements.slice(offset, offset + chunkSize));
  await runBatchChunks(statements, chunkSize, offset + chunkSize);
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe('search routes', () => {
  it('allows unauthenticated search for public packages only', async () => {
    const adminToken = await seedRegistryToken({ tokenKind: 'admin' });
    const publicPackageName = `pkg-public-search-${crypto.randomUUID()}`;
    const privatePackageName = `@scope-${crypto.randomUUID()}/private-search`;
    const keyword = `visibilitysearch-${crypto.randomUUID()}`;
    await publishViaRoute(publicPackageName, '1.0.0', adminToken, [keyword], 'public');
    await publishViaRoute(privatePackageName, '1.0.0', adminToken, [keyword], 'restricted');

    const response = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/-/v1/search?text=${encodeURIComponent(keyword)}`,
    );
    const body = await response.json<SearchResponseBody>();
    const names = body.objects.map((item) => item.package.name);

    expect(response.status).toBe(200);
    expect(names).toContain(publicPackageName);
    expect(names).not.toContain(privatePackageName);
  });

  it('returns npm search result fields while preserving private visibility filtering', async () => {
    const adminToken = await seedRegistryToken({ tokenKind: 'admin' });
    const keyword = `contractsearch${crypto.randomUUID().replaceAll('-', '')}`;
    const publicPackageName = `pkg-contract-public-${crypto.randomUUID()}`;
    const privatePackageName = `@contract-${crypto.randomUUID()}/private`;

    await publishViaRoute(publicPackageName, '1.0.0', adminToken, [keyword], 'public');
    await publishViaRoute(privatePackageName, '1.0.0', adminToken, [keyword], 'restricted');

    const response = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/-/v1/search?text=${encodeURIComponent(keyword)}`,
    );
    const body = await response.json<SearchResponseBody>();
    const names = body.objects.map((item) => item.package.name);
    const first = body.objects[0];

    expect(response.status).toBe(200);
    expect(names).toEqual([publicPackageName]);
    expect(first).toMatchObject({
      downloads: { monthly: 0, weekly: 0 },
      dependents: 0,
      flags: { insecure: 0 },
      package: {
        name: publicPackageName,
        sanitized_name: publicPackageName,
        publisher: { username: expect.stringMatching(/.+/), email: '' },
        links: expect.objectContaining({
          npm: `${testEnv.NPM_REGISTRY_PUBLIC_URL}/${encodeURIComponent(publicPackageName)}`,
        }),
      },
    });
    expect(first?.package.maintainers).toEqual([first?.package.publisher]);
    expect(first?.updated).toEqual(expect.any(String));
    expect(body.total).toBe(1);
  });

  it('rejects invalid pagination query parameters', async () => {
    const token = await seedRegistryToken({ tokenKind: 'admin' });
    const response = await exports.default.fetch('http://localhost/-/v1/search?text=x&size=abc', {
      headers: authHeaders(token),
    });
    expect(response.status).toBe(400);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Vary')).toBe('Authorization');
    await expect(response.json()).resolves.toMatchObject({ code: 'E_SEARCH_INVALID' });
  });

  it('clamps oversized search pages instead of rejecting them', async () => {
    const token = await seedRegistryToken({ tokenKind: 'admin' });
    const response = await exports.default.fetch('http://localhost/-/v1/search?text=x&size=1000', {
      headers: authHeaders(token),
    });
    expect(response.status).toBe(200);
  });

  it('rejects search queries that exceed the maximum text length', async () => {
    const response = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/-/v1/search?text=${'a'.repeat(513)}`,
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'query text is too long',
      code: 'ERR_TEXT_TOO_LONG',
    });
  });

  it('returns matching package results for visible packages', async () => {
    const packageName = `pkg-search-route-${crypto.randomUUID()}`;
    const token = await seedRegistryToken({ tokenKind: 'admin' });
    await publishViaRoute(packageName, '1.0.0', token, ['routekeyword']);

    const response = await exports.default.fetch('http://localhost/-/v1/search?text=routekeyword', {
      headers: authHeaders(token),
    });
    const body = await response.json<SearchResponseBody>();

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Vary')).toBe('Authorization');
    expect(body.total).toBeGreaterThanOrEqual(1);
    expect(body.objects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          package: expect.objectContaining({
            name: packageName,
            version: '1.0.0',
          }),
        }),
      ]),
    );
  });

  it('returns public and readable private packages for authenticated search', async () => {
    const adminToken = await seedRegistryToken({ tokenKind: 'admin' });
    const publicPackageName = `pkg-auth-public-search-${crypto.randomUUID()}`;
    const privatePackageName = `@scope-${crypto.randomUUID()}/auth-private-search`;
    const keyword = `authvisibilitysearch-${crypto.randomUUID()}`;
    await publishViaRoute(publicPackageName, '1.0.0', adminToken, [keyword], 'public');
    await publishViaRoute(privatePackageName, '1.0.0', adminToken, [keyword], 'restricted');

    const readToken = await seedRegistryToken({
      tokenKind: 'automation',
      tokenScopes: [{ entity: 'package', action: 'read', target: privatePackageName }],
    });
    const response = await exports.default.fetch(
      `http://localhost/-/v1/search?text=${encodeURIComponent(keyword)}`,
      {
        headers: authHeaders(readToken),
      },
    );
    const body = await response.json<SearchResponseBody>();
    const names = body.objects.map((item) => item.package.name);

    expect(response.status).toBe(200);
    expect(names).toContain(publicPackageName);
    expect(names).toContain(privatePackageName);
  });

  it('hides search results without package read permission', async () => {
    const packageName = `pkg-search-hidden-${crypto.randomUUID()}`;
    const adminToken = await seedRegistryToken({ tokenKind: 'admin' });
    const readOtherToken = await seedRegistryToken({
      tokenKind: 'automation',
      tokenScopes: [{ entity: 'package', action: 'read', target: 'other-package' }],
    });

    await publishViaRoute(packageName, '1.0.0', adminToken, ['hiddenkeyword'], 'restricted');

    const response = await exports.default.fetch(
      'http://localhost/-/v1/search?text=hiddenkeyword',
      {
        headers: authHeaders(readOtherToken),
      },
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      total: 0,
      objects: [],
    });
  });

  it('treats invalid bearer tokens like anonymous search', async () => {
    const adminToken = await seedRegistryToken({ tokenKind: 'admin' });
    const publicPackageName = `pkg-invalid-bearer-public-search-${crypto.randomUUID()}`;
    const privatePackageName = `@scope-${crypto.randomUUID()}/invalid-bearer-private-search`;
    const keyword = `invalidbearersearch-${crypto.randomUUID()}`;
    await publishViaRoute(publicPackageName, '1.0.0', adminToken, [keyword], 'public');
    await publishViaRoute(privatePackageName, '1.0.0', adminToken, [keyword], 'restricted');

    const response = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/-/v1/search?text=${encodeURIComponent(keyword)}`,
      {
        headers: {
          Authorization: 'Bearer invalid-token',
        },
      },
    );
    const body = await response.json<SearchResponseBody>();
    const names = body.objects.map((item) => item.package.name);

    expect(response.status).toBe(200);
    expect(names).toContain(publicPackageName);
    expect(names).not.toContain(privatePackageName);
    expect(body.objects[0]).not.toHaveProperty('visibility');
    expect(body.objects[0]).not.toHaveProperty('scope');
  });

  it('paginates after filtering private search candidates', async () => {
    const keyword = `windowsearch${crypto.randomUUID().replaceAll('-', '')}`;
    const publicPackageName = `pkg-window-public-${crypto.randomUUID()}`;
    await seedSearchIndexedPackages({
      keyword,
      privateCount: 1001,
      publicPackageName,
    });

    const response = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/-/v1/search?text=${encodeURIComponent(keyword)}&size=1`,
    );
    const body = await response.json<SearchResponseBody>();
    const names = body.objects.map((item) => item.package.name);

    expect(response.status).toBe(200);
    expect(body.total).toBe(1);
    expect(names).toEqual([publicPackageName]);
  });

  describe('qualifiers', () => {
    it('filters by scope, keywords, stability, and exact name', async () => {
      const token = await seedRegistryToken({ tokenKind: 'admin' });
      const id = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
      const scope = `qual${id}`;
      const widget = `@${scope}/widget`;
      const tool = `${scope}-tool`;
      const other = `qualother${id}`;
      await publishViaRoute(widget, '0.3.0', token, [`ui${id}`, `forms${id}`]);
      await publishViaRoute(tool, '1.2.0', token, [`tools${id}`]);
      await publishViaRoute(other, '1.0.0', token, [`ui${id}`]);
      const search = async (text: string): Promise<Array<string>> => {
        const response = await fetchWithRegistryAuthDisabled(
          testEnv,
          `/-/v1/search?text=${encodeURIComponent(text)}`,
          {
            headers: authHeaders(token),
          },
        );
        expect(response.status).toBe(200);
        const body = await response.json<SearchResponseBody>();
        return body.objects.map((item) => item.package.name);
      };
      await expect(search(`scope:${scope}`)).resolves.toEqual([widget]);
      await expect(search(`scope:@${scope.toUpperCase()}`)).resolves.toEqual([widget]);
      expect((await search(`keywords:ui${id},forms${id}`)).toSorted()).toEqual(
        [other, widget].toSorted(),
      );
      await expect(search(`keywords:ui${id}+forms${id}`)).resolves.toEqual([widget]);
      await expect(search(`keywords:ui${id},-forms${id}`)).resolves.toEqual([other]);
      await expect(search(`${scope} not:unstable`)).resolves.toEqual([tool]);
      await expect(search(`${scope} is:unstable`)).resolves.toEqual([widget]);
      await expect(search(`${scope} scope:${scope}`)).resolves.toEqual([widget]);
      await expect(search(`${scope} is:insecure`)).resolves.toEqual([]);
      await expect(search(`${scope} not:insecure scope:${scope}`)).resolves.toEqual([widget]);
      await expect(search(`unknown:${id}`)).resolves.toEqual([]);
    });

    it('ranks an exact package name first unless boost-exact is false', async () => {
      const token = await seedRegistryToken({ tokenKind: 'admin' });
      const id = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
      const exact = `zz${id}-yy${id}`;
      const rival = `yy${id}-zz${id}`;
      await publishViaRoute(exact, '1.0.0', token, []);
      await publishViaRoute(rival, '1.0.0', token, []);
      await expect(searchPackageNames(exact)).resolves.toEqual([exact, rival]);
      await expect(searchPackageNames(`${exact} boost-exact:false`)).resolves.toEqual([
        rival,
        exact,
      ]);
    });

    it('does not reveal private packages through qualifiers', async () => {
      const token = await seedRegistryToken({ tokenKind: 'admin' });
      const scope = `qualpriv${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
      const name = `@${scope}/secret`;
      await publishViaRoute(name, '1.0.0', token, [`secretkw${scope}`], 'restricted');

      const anonymous = await fetchWithRegistryAuthDisabled(
        testEnv,
        `/-/v1/search?text=scope:${scope}`,
      );
      const keyword = await fetchWithRegistryAuthDisabled(
        testEnv,
        `/-/v1/search?text=keywords:secretkw${scope}`,
      );

      await expect(anonymous.json()).resolves.toMatchObject({ total: 0, objects: [] });
      await expect(keyword.json()).resolves.toMatchObject({ total: 0, objects: [] });
    });
  });

  it('requires a valid registry bearer token when registry auth is enabled', async () => {
    const token = await seedRegistryToken({ tokenKind: 'admin' });

    const unauthenticated = await fetchWithRegistryAuthRequired(
      testEnv,
      '/-/v1/search?text=package',
    );
    const invalid = await fetchWithRegistryAuthRequired(testEnv, '/-/v1/search?text=package', {
      headers: { Authorization: 'Bearer invalid-token' },
    });
    const authenticated = await fetchWithRegistryAuthRequired(
      testEnv,
      '/-/v1/search?text=package',
      {
        headers: authHeaders(token),
      },
    );

    expect(unauthenticated.status).toBe(401);
    await expect(unauthenticated.json()).resolves.toMatchObject({ code: 'E_AUTH_REQUIRED' });
    expect(invalid.status).toBe(401);
    expect(authenticated.status).toBe(200);
  });
});

async function seedRegistryToken(options: {
  tokenKind?: 'admin' | 'automation' | 'oidc_session';
  tokenScopes?: Array<TokenScopeSeed>;
}): Promise<string> {
  const id = crypto.randomUUID();
  const token = `fnt_${id.replaceAll('-', '')}`;
  const tokenId = `token-${id}`;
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
        kind,
        readonly,
        can_read,
        can_publish
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
  )
    .bind(
      tokenId,
      tokenId,
      tokenPrefixForSecret(token),
      await hashTokenSecret(token),
      maskTokenSecret(token),
      ownerUserId,
      options.tokenKind ?? 'admin',
      0,
      1,
      1,
    )
    .run();

  await Promise.all(
    (options.tokenScopes ?? []).map((scopeSeed) =>
      testEnv.DB.prepare(
        'INSERT INTO npm_token_scopes (token_id, entity, action, target) VALUES (?, ?, ?, ?)',
      )
        .bind(tokenId, scopeSeed.entity, scopeSeed.action, scopeSeed.target)
        .run(),
    ),
  );

  return token;
}

async function publishViaRoute(
  packageName: string,
  version: string,
  token: string,
  keywords: Array<string>,
  access?: 'public' | 'restricted',
): Promise<void> {
  await seedOrganizationForPackage(packageName);

  const response = await exports.default.fetch(
    `http://localhost/${encodeURIComponent(packageName)}`,
    {
      method: 'PUT',
      body: JSON.stringify(publishDocument(packageName, version, keywords, access)),
      headers: {
        ...authHeaders(token),
        'Content-Type': 'application/json',
      },
    },
  );
  expect(response.status).toBe(200);
}

async function seedOrganizationForPackage(packageName: string): Promise<void> {
  const scopeEnd = packageName.indexOf('/');
  if (!packageName.startsWith('@') || scopeEnd < 0) {
    return;
  }

  const scope = packageName.slice(0, scopeEnd);
  const slug = scope.slice(1);
  await testEnv.DB.prepare(
    `
      INSERT OR IGNORE INTO npm_organizations (
        id,
        slug,
        scope,
        display_name,
        status
      )
      VALUES (?, ?, ?, ?, 'active')
    `,
  )
    .bind(`org_${crypto.randomUUID().replaceAll('-', '').slice(0, 21)}`, slug, scope, slug)
    .run();
}

function publishDocument(
  packageName: string,
  version: string,
  keywords: Array<string>,
  access?: 'public' | 'restricted',
) {
  const attachmentName = `${packageName.split('/').at(-1)}-${version}.tgz`;
  const bytes = packageArchive(packageName, version);
  const base = {
    _id: packageName,
    name: packageName,
    description: 'route search fixture',
    'dist-tags': {
      latest: version,
    },
    versions: {
      [version]: {
        name: packageName,
        version,
        description: 'route search fixture',
        keywords,
        dist: {
          tarball: `${testEnv.NPM_REGISTRY_PUBLIC_URL}/${encodeURIComponent(packageName)}/-/${attachmentName}`,
        },
      },
    },
    _attachments: {
      [attachmentName]: {
        content_type: 'application/octet-stream',
        data: btoa(String.fromCharCode(...bytes)),
        length: bytes.byteLength,
      },
    },
  };
  return access === undefined ? base : { ...base, access };
}

function authHeaders(token: string) {
  return {
    Authorization: `Bearer ${token}`,
  };
}

async function seedSearchIndexedPackages(input: {
  keyword: string;
  privateCount: number;
  publicPackageName: string;
}): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const statements: Array<D1PreparedStatement> = [];

  for (let index = 0; index < input.privateCount; index += 1) {
    statements.push(
      ...searchIndexPackageStatements({
        packageName: `@private-${crypto.randomUUID()}/pkg-${index}`,
        visibility: 'private',
        keyword: input.keyword,
        weight: 100,
        now,
      }),
    );
  }

  statements.push(
    ...searchIndexPackageStatements({
      packageName: input.publicPackageName,
      visibility: 'public',
      keyword: input.keyword,
      weight: 1,
      now,
    }),
  );

  await runBatchChunks(statements, 75);
}

function searchIndexPackageStatements(input: {
  packageName: string;
  visibility: 'public' | 'private';
  keyword: string;
  weight: number;
  now: number;
}): Array<D1PreparedStatement> {
  const version = '1.0.0';
  const scopeEnd = input.packageName.indexOf('/');
  const scope =
    input.packageName.startsWith('@') && scopeEnd > 0 ? input.packageName.slice(0, scopeEnd) : null;
  const organizationId =
    scope === null
      ? null
      : `org_${scope
          .slice(1)
          .replaceAll(/[^a-z0-9]/g, '')
          .slice(0, 16)}_${input.now}`;
  const manifest = {
    name: input.packageName,
    version,
    description: 'search window fixture',
    keywords: [input.keyword],
  };
  const statements: Array<D1PreparedStatement> = [];
  if (scope !== null && organizationId !== null) {
    const slug = scope.slice(1);
    statements.push(
      testEnv.DB.prepare(
        `
          INSERT OR IGNORE INTO npm_organizations (
            id,
            slug,
            scope,
            display_name,
            status
          )
          VALUES (?, ?, ?, ?, 'active')
        `,
      ).bind(organizationId, slug, scope, slug),
    );
  }

  statements.push(
    testEnv.DB.prepare(
      `
        INSERT INTO npm_packages (
          name,
          normalized_name,
          scope,
          organization_id,
          visibility,
          description,
          keywords_json,
          maintainers_json,
          metadata_rev,
          created_at,
          updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
    ).bind(
      input.packageName,
      input.packageName,
      scope,
      organizationId,
      input.visibility,
      'search window fixture',
      JSON.stringify([input.keyword]),
      '[]',
      '1-search-window',
      input.now,
      input.now,
    ),
    testEnv.DB.prepare(
      `
        INSERT INTO npm_package_versions (
          package_name,
          version,
          status,
          manifest_json,
          abbreviated_manifest_json,
          keywords_json,
          dependencies_json,
          dev_dependencies_json,
          peer_dependencies_json,
          optional_dependencies_json,
          created_at,
          activated_at
        )
        VALUES (?, ?, 'active', ?, ?, ?, '{}', '{}', '{}', '{}', ?, ?)
      `,
    ).bind(
      input.packageName,
      version,
      JSON.stringify(manifest),
      JSON.stringify({ name: input.packageName, version }),
      JSON.stringify([input.keyword]),
      input.now,
      input.now,
    ),
    testEnv.DB.prepare(
      'INSERT INTO npm_search_tokens (token, package_name, version, weight, created_at) VALUES (?, ?, ?, ?, ?)',
    ).bind(input.keyword.toLowerCase(), input.packageName, version, input.weight, input.now),
  );

  return statements;
}

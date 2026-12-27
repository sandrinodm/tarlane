import { runSql } from '@tarlane/db/test/client';
import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

import { packageArchive } from '../../test/archive.ts';
import { createDb } from '../../test/db.ts';
import { testEnv } from '../../test/env.ts';
import { runRegistry } from '../../test/run.ts';
import { activatePublish, validatePublishDocument } from '../publish/index.ts';
import { parseSearchQualifiers, Search } from './index.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

/**
 * Searches through the Search service, as route handlers do.
 */
function searchWith(input: Parameters<Search['Service']['search']>[0]) {
  return Search.use((search) => search.search(input));
}

describe('package search helpers', () => {
  it('parses npm search qualifiers and leaves unknown ones as text', () => {
    expect(
      parseSearchQualifiers(
        'ui SCOPE:@Acme keywords:a+b,c,-d author:Jane is:unstable not:insecure foo:bar',
      ),
    ).toEqual({
      text: 'ui foo:bar',
      scopes: ['@acme'],
      keywords: [{ anyOf: [['a', 'b'], ['c']], none: ['d'] }],
      people: ['jane'],
      unstable: true,
      stable: false,
      insecure: false,
      boostExact: true,
    });
    expect(parseSearchQualifiers('is:insecure boost-exact:false is:other scope:')).toMatchObject({
      text: 'is:other scope:',
      insecure: true,
      boostExact: false,
    });
  });

  it('indexes published packages and finds by name, keyword, and description', async () => {
    const packageName = `pkg-search-${crypto.randomUUID()}`;
    await publishFixture(packageName, '1.0.0', {
      description: 'special description token',
      keywords: ['needlekeyword'],
    });

    await expect(
      runRegistry(testEnv, searchWith({ text: packageName, size: 10, from: 0 })),
    ).resolves.toMatchObject({
      total: 1,
      objects: [{ package: { name: packageName, version: '1.0.0' } }],
    });
    await expect(
      runRegistry(testEnv, searchWith({ text: 'needlekeyword', size: 10, from: 0 })),
    ).resolves.toMatchObject({
      total: 1,
      objects: [{ package: { name: packageName } }],
    });
    await expect(
      runRegistry(testEnv, searchWith({ text: 'special', size: 10, from: 0 })),
    ).resolves.toMatchObject({
      total: 1,
      objects: [{ package: { name: packageName } }],
    });
  });

  it('supports pagination', async () => {
    const token = `shared${crypto.randomUUID().replaceAll('-', '')}`;
    await publishFixture(`pkg-page-a-${crypto.randomUUID()}`, '1.0.0', { keywords: [token] });
    await publishFixture(`pkg-page-b-${crypto.randomUUID()}`, '1.0.0', { keywords: [token] });
    await publishFixture(`pkg-page-c-${crypto.randomUUID()}`, '1.0.0', { keywords: [token] });

    const firstPage = await runRegistry(testEnv, searchWith({ text: token, size: 2, from: 0 }));
    const secondPage = await runRegistry(testEnv, searchWith({ text: token, size: 2, from: 2 }));

    expect(firstPage.total).toBeGreaterThanOrEqual(3);
    expect(firstPage.objects).toHaveLength(2);
    expect(secondPage.objects.length).toBeGreaterThanOrEqual(1);
  });

  it('returns one package-level result when multiple active versions match', async () => {
    const token = `multiversion${crypto.randomUUID().replaceAll('-', '')}`;
    const packageName = `pkg-search-multiversion-${crypto.randomUUID()}`;
    await publishFixture(packageName, '1.0.0', { keywords: [token] });
    await publishFixture(packageName, '1.1.0', { keywords: [token] });

    const result = await runRegistry(testEnv, searchWith({ text: token, size: 10, from: 0 }));
    expect(result.total).toBe(1);
    expect(result.objects).toEqual([
      expect.objectContaining({
        package: expect.objectContaining({
          name: packageName,
          version: '1.1.0',
        }),
      }),
    ]);
  });

  it('applies visibility filtering before ranking and pagination', async () => {
    const token = `visible${crypto.randomUUID().replaceAll('-', '')}`;
    const publicPackageName = `pkg-visible-public-${crypto.randomUUID()}`;
    const privatePackageName = `@visible-${crypto.randomUUID()}/private`;
    await publishFixture(privatePackageName, '1.0.0', { keywords: [token], access: 'restricted' });
    await publishFixture(publicPackageName, '1.0.0', { keywords: [token], access: 'public' });

    const result = await runRegistry(
      testEnv,
      searchWith({
        text: token,
        size: 1,
        from: 0,
        visibility: {
          kind: 'readable',
          packageNames: [],
          scopes: [],
          includeAllPrivate: false,
        },
      }),
    );
    expect(result.total).toBe(1);
    expect(result.objects).toEqual([
      expect.objectContaining({
        package: expect.objectContaining({ name: publicPackageName, version: '1.0.0' }),
      }),
    ]);
  });

  it('excludes inactive package versions even when search tokens remain', async () => {
    const packageName = `pkg-search-inactive-${crypto.randomUUID()}`;
    await publishFixture(packageName, '1.0.0', { keywords: ['gone-inactive'] });

    const db = createDb(testEnv);
    await runSql(db`DELETE FROM "npm_dist_tags"
WHERE "npm_dist_tags"."package_name" = ${packageName}`);
    await runSql(db`UPDATE "npm_packages" SET "latest_version" = ${null}
WHERE "npm_packages"."name" = ${packageName}`);
    await runSql(db`UPDATE "npm_package_versions" SET "status" = ${'yanked'}
WHERE (("npm_package_versions"."package_name" = ${packageName}) AND ("npm_package_versions"."version" = ${'1.0.0'}))`);

    await expect(
      runRegistry(testEnv, searchWith({ text: 'gone-inactive', size: 10, from: 0 })),
    ).resolves.toMatchObject({
      total: 0,
      objects: [],
    });
  });

  it('applies every author and maintainer qualifier up to the documented limit', async () => {
    const token = `people${crypto.randomUUID().replaceAll('-', '')}`;
    const packageName = `pkg-people-${crypto.randomUUID()}`;
    await publishFixture(packageName, '1.0.0', { keywords: [token] });
    const maintainers = Array.from({ length: 20 }, (_, index) => ({
      name: `Person${index}`,
      email: `person${index}@example.com`,
    }));
    await runSql(createDb(testEnv)`UPDATE "npm_packages" SET
      "maintainers_json" = ${JSON.stringify(maintainers)},
      "author_json" = ${JSON.stringify({ name: 'Writer', email: 'writer@example.com' })}
      WHERE "npm_packages"."name" = ${packageName}`);
    const total = async (qualifiers: Array<string>) => {
      const text = [token, ...qualifiers].join(' ');
      return (await runRegistry(testEnv, searchWith({ text, size: 10, from: 0 }))).total;
    };
    // Names and emails match on the author and on maintainers, whatever the qualifier is called.
    expect(await total(['author:writer', 'maintainer:writer@example.com'])).toBe(1);
    expect(await total(['author:person3', 'maintainer:PERSON4@example.com'])).toBe(1);
    expect(await total(['author:nobody'])).toBe(0);

    const everyone = maintainers.map(({ name }) => `maintainer:${name}`);
    expect(parseSearchQualifiers(everyone.join(' ')).people).toHaveLength(20);
    expect(await total(everyone)).toBe(1);
    // One value that does not match excludes the package, also past the sixth.
    expect(await total([...everyone.slice(0, 6), 'maintainer:nobody'])).toBe(0);
    expect(await total([...everyone.slice(0, 19), 'maintainer:nobody'])).toBe(0);
  });

  it('drops empty keyword groups and bounds combined SQL binds below D1 limits', async () => {
    expect(parseSearchQualifiers('keywords:+')).toMatchObject({ keywords: [] });
    expect(parseSearchQualifiers('keywords:+,+,-')).toMatchObject({ keywords: [] });
    await expect(
      runRegistry(testEnv, searchWith({ text: 'keywords:+', size: 10, from: 0 })),
    ).resolves.toMatchObject({ total: 0, objects: [] });

    const manyKeywords = Array.from({ length: 120 }, (_, index) => `k${index}`).join('+');
    const parsedMany = parseSearchQualifiers(`keywords:${manyKeywords}`);
    const totalKeywords = parsedMany.keywords.reduce(
      (sum, filter) =>
        sum +
        filter.none.length +
        filter.anyOf.reduce((groupSum, group) => groupSum + group.length, 0),
      0,
    );
    expect(totalKeywords).toBeLessThanOrEqual(24);

    // Combining 16 prefix tokens, 20 author qualifiers, and 60 +-separated keywords must execute
    // cleanly without hitting D1's 100-parameter limit.
    const freeTokens = Array.from({ length: 16 }, (_, index) => `token${index}`).join(' ');
    const authors = Array.from({ length: 20 }, (_, index) => `author:user${index}`).join(' ');
    const plusKeywords = `keywords:${Array.from({ length: 60 }, (_, index) => `kw${index}`).join('+')}`;
    const result = await runRegistry(
      testEnv,
      searchWith({
        text: `${freeTokens} ${authors} ${plusKeywords}`,
        size: 10,
        from: 0,
        visibility: { kind: 'token', tokenId: 'tok_search_bound' },
      }),
    );
    expect(result.objects).toEqual([]);
  });
});

/**
 * The optional fields a search fixture publishes with.
 */
type FixtureOptions = {
  description?: string;
  keywords?: Array<string>;
  access?: 'public' | 'restricted';
};

async function publishFixture(
  packageName: string,
  version: string,
  options: FixtureOptions = {},
): Promise<{
  rev: string;
}> {
  const publish = await runRegistry(
    testEnv,
    validatePublishDocument({
      routePackageName: packageName,
      document: publishDocument(packageName, version, options),
      maxPublishBytes: 4096,
      maxReadmeBytesInD1: 1024,
    }),
  );

  await seedOrganizationForPackage(packageName);

  const activated = await runRegistry(
    testEnv,
    activatePublish({
      publish,
      tokenId: null,
      actor: 'vitest',
    }),
  );
  return {
    rev: activated.metadataRev,
  };
}

async function seedOrganizationForPackage(packageName: string): Promise<void> {
  const scopeEnd = packageName.indexOf('/');
  if (!packageName.startsWith('@') || scopeEnd < 0) {
    return;
  }

  const scope = packageName.slice(0, scopeEnd);
  const slug = scope.slice(1);
  await runSql(createDb(testEnv)`INSERT INTO "npm_organizations" ${createDb(testEnv).insert({
    id: `org_${crypto.randomUUID().replaceAll('-', '').slice(0, 21)}`,
    slug,
    scope,
    displayName: slug,
    status: 'active',
  })}
ON CONFLICT ("scope") DO NOTHING`);
}

/**
 * Minimal publish document shape built for search indexing tests.
 */
type SearchPublishDocument = {
  _id: string;
  name: string;
  access?: 'public' | 'restricted';
  description: string;
  'dist-tags': {
    latest: string;
  };
  versions: {
    [version: string]: {
      name: string;
      version: string;
      description: string;
      keywords: Array<string>;
      dist: {
        tarball: string;
      };
    };
  };
  _attachments: {
    [filename: string]: {
      content_type: string;
      data: string;
      length: number;
    };
  };
};

function publishDocument(
  packageName: string,
  version: string,
  options: FixtureOptions,
): SearchPublishDocument {
  const attachmentName = `${packageName.split('/').at(-1)}-${version}.tgz`;
  const bytes = packageArchive(packageName, version);
  const encodedName = encodeURIComponent(packageName);
  const document: SearchPublishDocument = {
    _id: packageName,
    name: packageName,
    description: options.description ?? 'search fixture',
    'dist-tags': {
      latest: version,
    },
    versions: {
      [version]: {
        name: packageName,
        version,
        description: options.description ?? 'search fixture',
        keywords: options.keywords ?? [],
        dist: {
          tarball: `${testEnv.NPM_REGISTRY_PUBLIC_URL}/${encodedName}/-/${attachmentName}`,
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
  if (options.access !== undefined) {
    document.access = options.access;
  }

  return document;
}

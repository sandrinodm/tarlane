import type { RegistryManagementFixture, RegistryManagementTestDb } from '@/test/test-utils.ts';
import type * as schema from '@tarlane/db';
import type { Insert } from '@tarlane/db';

import { getRegistryManagementHandler } from '@/features/registry/operations.server.ts';
import { layerTestObjectStorage, makeTestR2ObjectBody, runTest } from '@/test/runtime.ts';
import { createRegistryManagementFixture, seedRows } from '@/test/test-utils.ts';
import { runSql } from '@tarlane/db/test/client';
import { StorageError } from '@tarlane/storage';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { getPackageDetailHandler } from './operations.server.ts';

type BucketGet = (key: string) => Promise<R2ObjectBody | null>;

const serverFunctionMocks = {
  user: {
    id: 'operator-a',
    email: 'admin@example.com',
    displayName: null,
    role: 'admin' as 'admin' | 'member',
  },
};

describe('getPackageDetail', () => {
  let fixture: RegistryManagementFixture;
  let bucketGet: ReturnType<typeof vi.fn<BucketGet>>;

  const getPackageDetail = (
    input: { data: unknown },
    user: typeof serverFunctionMocks.user | null = serverFunctionMocks.user,
  ) =>
    runTest(getPackageDetailHandler(input.data), {
      db: fixture.db,
      user,
      storage: layerTestObjectStorage({
        get: (key) =>
          Effect.tryPromise({
            try: () => bucketGet(key),
            catch: (cause) => new StorageError({ operation: 'get', key, cause }),
          }),
      }),
    });

  beforeEach(() => {
    fixture = createRegistryManagementFixture();
    bucketGet = vi.fn<BucketGet>(async () => null);
  });

  afterEach(() => {
    fixture.close();
    serverFunctionMocks.user.id = 'operator-a';
    serverFunctionMocks.user.role = 'admin';
  });

  it('exposes the viewer role on the package: admin, owner, maintainer, or none', async () => {
    await seedPackage(fixture.db);
    await seedRows(
      fixture.db,
      'users',
      ['own', 'maint', 'none'].map((id) => ({
        id,
        email: `${id}@example.com`,
        role: 'member' as const,
      })),
    );

    await runSql(
      fixture.db.batch(
        [
          { id: 'g1', userId: 'own', packageName: '@acme/widget', role: 'owner' },
          { id: 'g2', userId: 'maint', packageName: '@acme/widget', role: 'maintainer' },
        ].map(
          (record) => fixture.db`INSERT INTO "npm_publish_grants" ${fixture.db.insert(record)}`,
        ),
      ),
    );

    serverFunctionMocks.user.id = 'operator-a';
    serverFunctionMocks.user.role = 'admin';
    expect((await getPackageDetail({ data: { packageName: '@acme/widget' } }))?.viewerRole).toBe(
      'admin',
    );
    serverFunctionMocks.user.id = 'own';
    serverFunctionMocks.user.role = 'member';
    expect((await getPackageDetail({ data: { packageName: '@acme/widget' } }))?.viewerRole).toBe(
      'owner',
    );
    serverFunctionMocks.user.id = 'maint';
    serverFunctionMocks.user.role = 'member';
    expect((await getPackageDetail({ data: { packageName: '@acme/widget' } }))?.viewerRole).toBe(
      'maintainer',
    );
    serverFunctionMocks.user.id = 'none';
    serverFunctionMocks.user.role = 'member';
    expect(
      (await getPackageDetail({ data: { packageName: '@acme/widget' } }))?.viewerRole,
    ).toBeNull();
  });

  it('returns null for a missing package', async () => {
    await expect(getPackageDetail({ data: { packageName: '@acme/missing' } })).resolves.toBeNull();
  });

  it('returns latest active version overview with parsed manifest data and version README content from R2', async () => {
    await seedPackage(fixture.db);
    await seedVersion(fixture.db, {
      version: '1.2.3',
      manifestSummaryJson: JSON.stringify({
        author: { name: 'Ada' },
        bugs: { url: 'https://example.test/bugs' },
        funding: null,
        homepage: 'https://example.test/widget',
        repository: { type: 'git', url: 'https://example.test/repo.git' },
        maintainers: [{ name: 'maintainer' }],
        packageManager: 'pnpm@10.0.0',
        type: 'module',
        main: './dist/index.cjs',
        module: './dist/index.js',
        types: './dist/index.d.ts',
        exports: { '.': './dist/index.js' },
        bin: { widget: './bin/widget.js' },
        engines: { node: '>=20' },
        os: ['darwin', 'linux'],
        cpu: ['arm64', 'x64'],
      }),
      description: 'Version description',
      keywordsJson: JSON.stringify(['dashboard', 'package']),
      dependenciesJson: JSON.stringify({ '@acme/core': '^1.0.0' }),
      devDependenciesJson: JSON.stringify({ vitest: '^3.0.0' }),
      peerDependenciesJson: JSON.stringify({ react: '^19.0.0' }),
      optionalDependenciesJson: JSON.stringify({ fsevents: '^2.0.0' }),
      license: 'MIT',
      gitHead: 'abcdef',
      readmeR2Key: 'packages/acme-widget/1.2.3/readme.md',
      readmeFilename: 'README.md',
      activatedAt: 1234,
    });
    await seedVersion(fixture.db, {
      version: '2.0.0-beta.1',
      activatedAt: 1235,
    });
    await runSql(
      fixture.db.batch(
        [
          { packageName: '@acme/widget', tag: 'latest', version: '1.2.3' },
          { packageName: '@acme/widget', tag: 'beta', version: '2.0.0-beta.1' },
        ].map((record) => fixture.db`INSERT INTO "npm_dist_tags" ${fixture.db.insert(record)}`),
      ),
    );
    bucketGet = vi.fn<BucketGet>(async (key) =>
      makeTestR2ObjectBody(key, '# Widget\n\nVersion README', 'text/markdown'),
    );

    const result = await getPackageDetail({ data: { packageName: ' @acme/widget ' } });
    expect(result).toEqual({
      name: '@acme/widget',
      visibility: 'private',
      latestVersion: '1.2.3',
      viewerRole: 'admin',
      metadataRev: '1-test',
      distTags: {
        beta: '2.0.0-beta.1',
        latest: '1.2.3',
      },
      operation: {
        name: '@acme/widget',
        visibility: 'private',
        latestVersion: '1.2.3',
        metadataRev: '1-test',
        sourceRepository: null,
        organization: null,
        distTags: {
          beta: '2.0.0-beta.1',
          latest: '1.2.3',
        },
        versions: [
          { version: '2.0.0-beta.1', status: 'active', deprecated: null, quarantinePending: false },
          { version: '1.2.3', status: 'active', deprecated: null, quarantinePending: false },
        ],
      },
      olderVersions: null,
      latest: {
        version: '1.2.3',
        status: 'active',
        activatedAt: 1234,
        description: 'Version description',
        keywords: ['dashboard', 'package'],
        dependencies: { '@acme/core': '^1.0.0' },
        devDependencies: { vitest: '^3.0.0' },
        peerDependencies: { react: '^19.0.0' },
        optionalDependencies: { fsevents: '^2.0.0' },
        license: 'MIT',
        gitHead: 'abcdef',
        manifestSummary: {
          author: { name: 'Ada' },
          bugs: { url: 'https://example.test/bugs' },
          funding: null,
          homepage: 'https://example.test/widget',
          repository: { type: 'git', url: 'https://example.test/repo.git' },
          maintainers: [{ name: 'maintainer' }],
          packageManager: 'pnpm@10.0.0',
          type: 'module',
          main: './dist/index.cjs',
          module: './dist/index.js',
          types: './dist/index.d.ts',
          exports: { '.': './dist/index.js' },
          bin: { widget: './bin/widget.js' },
          engines: { node: '>=20' },
          os: ['darwin', 'linux'],
          cpu: ['arm64', 'x64'],
        },
        readme: {
          content: '# Widget\n\nVersion README',
          filename: 'README.md',
          source: 'version',
        },
      },
    });
    expect(bucketGet).toHaveBeenCalledWith('packages/acme-widget/1.2.3/readme.md');
  });

  it('falls back to legacy package README when latest version has no README key or R2 read fails', async () => {
    await seedPackage(fixture.db, {
      readme: 'Legacy README',
      readmeFilename: 'LEGACY.md',
    });
    await seedVersion(fixture.db, { version: '1.0.0' });
    await seedLatestDistTag(fixture.db, '1.0.0');

    await expect(
      getPackageDetail({ data: { packageName: '@acme/widget' } }),
    ).resolves.toMatchObject({
      latest: {
        readme: {
          content: 'Legacy README',
          filename: 'LEGACY.md',
          source: 'legacy-package',
        },
      },
    });

    await runSql(fixture.db`UPDATE "npm_package_versions" SET "readme_r2_key" = ${'packages/acme-widget/1.0.0/readme.md'}, "readme_filename" = ${'README.md'}
WHERE "npm_package_versions"."version" = ${'1.0.0'}`);
    bucketGet = vi.fn<BucketGet>(async () => {
      throw new Error('r2 unavailable');
    });

    await expect(
      getPackageDetail({ data: { packageName: '@acme/widget' } }),
    ).resolves.toMatchObject({
      latest: {
        readme: {
          content: 'Legacy README',
          filename: 'LEGACY.md',
          source: 'legacy-package',
        },
      },
    });
  });

  it('derives manifest summary for legacy version rows with empty stored summaries', async () => {
    await seedPackage(fixture.db, {
      homepage: 'https://package.example.test',
      repositoryJson: JSON.stringify({ type: 'git', url: 'https://package.example.test/repo.git' }),
      authorJson: JSON.stringify({ name: 'Package Author' }),
      maintainersJson: JSON.stringify([{ name: 'Legacy Maintainer' }]),
    });
    await seedVersion(fixture.db, {
      version: '1.0.0',
      manifestJson: JSON.stringify({
        name: '@acme/widget',
        version: '1.0.0',
        author: { name: 'Manifest Author' },
        bugs: { url: 'https://manifest.example.test/issues' },
        funding: { url: 'https://manifest.example.test/fund' },
        repository: { type: 'git', url: 'https://manifest.example.test/repo.git' },
        packageManager: 'pnpm@10.0.0',
        type: 'module',
        main: './dist/index.cjs',
        module: './dist/index.js',
        typings: './dist/index.d.ts',
        exports: { '.': './dist/index.js' },
        bin: { widget: './bin/widget.js' },
        engines: { node: '>=20' },
        os: ['linux'],
        cpu: ['x64'],
      }),
      manifestSummaryJson: '{}',
    });
    await seedLatestDistTag(fixture.db, '1.0.0');

    await expect(
      getPackageDetail({ data: { packageName: '@acme/widget' } }),
    ).resolves.toMatchObject({
      latest: {
        manifestSummary: {
          author: { name: 'Manifest Author' },
          bugs: { url: 'https://manifest.example.test/issues' },
          funding: { url: 'https://manifest.example.test/fund' },
          homepage: 'https://package.example.test',
          repository: { type: 'git', url: 'https://manifest.example.test/repo.git' },
          maintainers: [{ name: 'Legacy Maintainer' }],
          packageManager: 'pnpm@10.0.0',
          type: 'module',
          main: './dist/index.cjs',
          module: './dist/index.js',
          types: './dist/index.d.ts',
          exports: { '.': './dist/index.js' },
          bin: { widget: './bin/widget.js' },
          engines: { node: '>=20' },
          os: ['linux'],
          cpu: ['x64'],
        },
      },
    });
  });

  it('returns latest null when package has no latest version', async () => {
    await seedPackage(fixture.db);

    await expect(
      getPackageDetail({ data: { packageName: '@acme/widget' } }),
    ).resolves.toMatchObject({
      latestVersion: null,
      latest: null,
    });
  });

  it('does not throw on wrong-shaped JSON fields and returns safe defaults', async () => {
    await seedPackage(fixture.db);
    await seedVersion(fixture.db, {
      version: '1.0.0',
      manifestSummaryJson: JSON.stringify([]),
      keywordsJson: '{"not":"an array"}',
      dependenciesJson: JSON.stringify(null),
      devDependenciesJson: JSON.stringify({ vitest: 3 }),
      peerDependenciesJson: JSON.stringify(['react']),
      optionalDependenciesJson: JSON.stringify(null),
    });
    await seedLatestDistTag(fixture.db, '1.0.0');

    await expect(
      getPackageDetail({ data: { packageName: '@acme/widget' } }),
    ).resolves.toMatchObject({
      latest: {
        manifestSummary: defaultManifestSummary(),
        keywords: [],
        dependencies: {},
        devDependencies: {},
        peerDependencies: {},
        optionalDependencies: {},
      },
    });
  });

  it('loads operational details by name for a package outside the latest 100 packages', async () => {
    await seedPackage(fixture.db, {
      repositoryJson: JSON.stringify({ url: 'git+https://example.test/oldest.git' }),
    });
    await runSql(fixture.db`UPDATE "npm_packages" SET "updated_at" = ${1}
WHERE "npm_packages"."name" = ${'@acme/widget'}`);
    await seedVersion(fixture.db, { version: '1.0.0' });
    await seedLatestDistTag(fixture.db, '1.0.0');
    await seedRows(
      fixture.db,
      'npm_packages',
      Array.from({ length: 100 }, (_, index) => ({
        name: `newer-${index}`,
        normalizedName: `newer-${index}`,
        visibility: 'private' as const,
        updatedAt: 1000 + index,
      })),
    );

    const overview = await runTest(getRegistryManagementHandler(), {
      db: fixture.db,
      user: { ...serverFunctionMocks.user },
    });
    expect(overview.packageOperations).toHaveLength(100);
    expect(overview.packageOperations.some((operation) => operation.name === '@acme/widget')).toBe(
      false,
    );

    const detail = await getPackageDetail({ data: { packageName: '@acme/widget' } });
    expect(detail?.operation).toMatchObject({
      name: '@acme/widget',
      sourceRepository: 'git+https://example.test/oldest.git',
      distTags: { latest: '1.0.0' },
      versions: [{ version: '1.0.0', status: 'active', deprecated: null }],
    });
  });

  it('rejects an empty package name before any query', async () => {
    await expect(getPackageDetail({ data: { packageName: '   ' } })).rejects.toThrow('packageName');
    await expect(getPackageDetail({ data: { packageName: 'a'.repeat(215) } })).rejects.toThrow(
      'packageName',
    );
    expect(fixture.sqlStatements).toEqual([]);
  });

  it('redirects anonymous requests before any query or R2 read', async () => {
    await seedPackage(fixture.db);
    const statementsBefore = fixture.sqlStatements.length;

    await expect(
      getPackageDetail({ data: { packageName: '@acme/widget' } }, null),
    ).rejects.toMatchObject({
      options: { to: '/login' },
    });
    expect(fixture.sqlStatements).toHaveLength(statementsBefore);
    expect(bucketGet).not.toHaveBeenCalled();
  });
});

async function seedPackage(
  db: RegistryManagementTestDb,
  {
    authorJson = null,
    homepage = null,
    maintainersJson = '[]',
    readme = null,
    readmeFilename = null,
    repositoryJson = null,
  }: {
    authorJson?: string | null;
    homepage?: string | null;
    maintainersJson?: string;
    readme?: string | null;
    readmeFilename?: string | null;
    repositoryJson?: string | null;
  } = {},
) {
  await runSql(
    db`INSERT INTO "npm_packages" ${db.insert({
      name: '@acme/widget',
      normalizedName: '@acme/widget',
      scope: '@acme',
      visibility: 'private',
      authorJson,
      homepage,
      maintainersJson,
      readme,
      readmeFilename,
      repositoryJson,
      latestVersion: null,
      metadataRev: '1-test',
      updatedAt: 100,
    })}`,
  );
}

async function seedVersion(
  db: RegistryManagementTestDb,
  input: Partial<Insert<typeof schema.packageVersions>> & { version: string },
) {
  await runSql(
    db`INSERT INTO "npm_package_versions" ${db.insert({
      packageName: '@acme/widget',
      version: input.version,
      status: input.status ?? 'active',
      manifestJson:
        input.manifestJson ?? JSON.stringify({ name: '@acme/widget', version: input.version }),
      abbreviatedManifestJson: JSON.stringify({ name: '@acme/widget', version: input.version }),
      manifestSummaryJson: input.manifestSummaryJson ?? '{}',
      description: input.description ?? null,
      keywordsJson: input.keywordsJson ?? '[]',
      dependenciesJson: input.dependenciesJson ?? '{}',
      devDependenciesJson: input.devDependenciesJson ?? '{}',
      peerDependenciesJson: input.peerDependenciesJson ?? '{}',
      optionalDependenciesJson: input.optionalDependenciesJson ?? '{}',
      license: input.license ?? null,
      gitHead: input.gitHead ?? null,
      createdAt: 100,
      activatedAt: input.activatedAt ?? null,
      readmeR2Key: input.readmeR2Key ?? null,
      readmeFilename: input.readmeFilename ?? null,
    })}`,
  );
}

async function seedLatestDistTag(db: RegistryManagementTestDb, version: string) {
  await runSql(
    db`INSERT INTO "npm_dist_tags" ${db.insert({
      packageName: '@acme/widget',
      tag: 'latest',
      version,
    })}`,
  );
}

function defaultManifestSummary() {
  return {
    author: null,
    bugs: null,
    funding: null,
    homepage: null,
    repository: null,
    maintainers: [],
    packageManager: null,
    type: null,
    main: null,
    module: null,
    types: null,
    exports: null,
    bin: null,
    engines: {},
    os: [],
    cpu: [],
  };
}

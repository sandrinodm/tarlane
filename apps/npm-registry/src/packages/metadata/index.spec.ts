import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

import type { JsonRecord } from '../../runtime/json.ts';

import { isJsonRecord } from '../../runtime/json.ts';
import { testEnv } from '../../test/env.ts';
import { runRegistry } from '../../test/run.ts';
import {
  getPackageMetadata,
  getTarballMetadata,
  getVersionMetadata,
  resolvePackumentMode,
} from './index.ts';

type VersionStatus = 'publishing' | 'active' | 'failed' | 'yanked';

type SeedVersion = {
  version: string;
  status?: VersionStatus;
  distTags?: Array<string>;
  attachTarball?: boolean;
  tarballName?: string;
  manifestJson?: unknown;
  abbreviatedManifestJson?: unknown;
  readme?: string;
  readmeFilename?: string;
};

type SeededPackage = {
  name: string;
  normalizedName: string;
  tarballs: Record<string, string>;
  r2Keys: Record<string, string>;
};

describe('metadata composer', () => {
  beforeAll(async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  it('selects abbreviated packuments from npm install accept headers', () => {
    expect(resolvePackumentMode(null)).toBe('full');
    expect(resolvePackumentMode('application/json')).toBe('full');
    expect(resolvePackumentMode('application/json, application/vnd.npm.install-v1+json')).toBe(
      'abbreviated',
    );
    expect(resolvePackumentMode('Application/Vnd.Npm.Install-V1+Json')).toBe('abbreviated');
    expect(
      resolvePackumentMode(
        'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*',
      ),
    ).toBe('abbreviated');
    expect(resolvePackumentMode('*/*')).toBe('full');
    expect(
      resolvePackumentMode('application/json;q=1, application/vnd.npm.install-v1+json;q=0'),
    ).toBe('full');
    expect(
      resolvePackumentMode('application/vnd.npm.install-v1+json;q=0.5, application/json;q=0.9'),
    ).toBe('full');
  });

  it('composes full packuments from active versions and active dist-tags only', async () => {
    const fixture = await seedPackage({
      name: `@scope/${uniquePackageName('meta')}`,
      versions: [
        { version: '1.0.0', status: 'active', distTags: ['latest'] },
        { version: '1.1.0', status: 'active', attachTarball: false },
        { version: '2.0.0', status: 'yanked' },
        { version: '3.0.0', status: 'publishing' },
      ],
    });
    const metadata = await runRegistry(testEnv, getPackageMetadata(fixture.normalizedName, 'full'));
    expect(metadata).not.toBeNull();
    expect(metadata?.contentType).toBe('application/json; charset=utf-8');
    expect(metadata?.metadataRev).toBe('1-0000000000000001');

    const body = expectRecord(metadata?.body);
    expect(Object.keys(body).toSorted()).toEqual([
      '_id',
      '_rev',
      'author',
      'description',
      'dist-tags',
      'homepage',
      'keywords',
      'license',
      'maintainers',
      'name',
      'readme',
      'readmeFilename',
      'repository',
      'time',
      'versions',
    ]);
    expect(body.name).toBe(fixture.name);
    expect(body.description).toBe('fixture package');
    expect(body.readme).toBe('fixture readme');
    expect(body.readmeFilename).toBe('README.md');
    expect(body.homepage).toBe('https://example.com/fixture');
    expect(body.repository).toEqual({ type: 'git', url: 'https://example.com/fixture.git' });
    expect(body.keywords).toEqual(['fixture', 'registry']);
    expect(body.license).toBe('MIT');
    expect(body.author).toEqual({ name: 'Fixture Author' });
    expect(body.maintainers).toEqual([{ name: 'Registry Maintainer' }]);
    expect(body['dist-tags']).toEqual({ latest: '1.0.0' });

    const versions = expectRecord(body.versions);
    expect(Object.keys(versions).toSorted()).toEqual(['1.0.0', '1.1.0']);

    const activeVersion = expectRecord(versions['1.0.0']);
    const activeDist = expectRecord(activeVersion.dist);
    expect(activeDist.tarball).toBe(
      `${testEnv.NPM_REGISTRY_PUBLIC_URL}/${encodeURIComponent(fixture.name)}/-/${fixture.tarballs['1.0.0']}`,
    );
    expect(activeDist.shasum).toBe('sha1-1.0.0');
    expect(activeDist.integrity).toBe('sha512-1.0.0');

    const noAttachmentVersion = expectRecord(versions['1.1.0']);
    const noAttachmentDist = expectRecord(noAttachmentVersion.dist);
    expect(noAttachmentDist).toEqual({ unpackedSize: 42 });

    const time = expectRecord(body.time);
    expect(time).toHaveProperty('created');
    expect(time).toHaveProperty('modified');
    expect(time).toHaveProperty('1.0.0');
    expect(time).toHaveProperty('1.1.0');
    expect(time).not.toHaveProperty('2.0.0');
    expect(time).not.toHaveProperty('3.0.0');
  });

  it('composes abbreviated packuments without full-only fields', async () => {
    const fixture = await seedPackage({
      versions: [{ version: '1.0.0', status: 'active', distTags: ['latest'] }],
    });
    const metadata = await runRegistry(
      testEnv,
      getPackageMetadata(fixture.normalizedName, 'abbreviated'),
    );
    expect(metadata).not.toBeNull();
    expect(metadata?.contentType).toBe('application/vnd.npm.install-v1+json; charset=utf-8');

    const body = expectRecord(metadata?.body);
    expect(Object.keys(body).toSorted()).toEqual([
      'dist-tags',
      'modified',
      'name',
      'time',
      'versions',
    ]);
    expect(body.name).toBe(fixture.name);
    expect(body).not.toHaveProperty('readme');
    expect(body).not.toHaveProperty('repository');
    expect(body['dist-tags']).toEqual({ latest: '1.0.0' });

    const versions = expectRecord(body.versions);
    const version = expectRecord(versions['1.0.0']);
    const dist = expectRecord(version.dist);
    expect(dist.tarball).toBe(
      `${testEnv.NPM_REGISTRY_PUBLIC_URL}/${encodeURIComponent(fixture.name)}/-/${fixture.tarballs['1.0.0']}`,
    );
    expect(dist.tarball).not.toBe('https://publisher.example/1.0.0.tgz');
  });

  it('composes full packuments with latest-version README from R2', async () => {
    const fixture = await seedPackage({
      versions: [
        { version: '1.0.0', status: 'active' },
        {
          version: '1.1.0',
          status: 'active',
          distTags: ['latest'],
          readme: 'latest version readme',
          readmeFilename: 'README.version.md',
        },
      ],
    });
    const metadata = await runRegistry(testEnv, getPackageMetadata(fixture.normalizedName, 'full'));
    const body = expectRecord(metadata?.body);
    expect(body.readme).toBe('latest version readme');
    expect(body.readmeFilename).toBe('README.version.md');
  });

  it('composes full packuments with package README fallback when latest version has no README key', async () => {
    const fixture = await seedPackage({
      versions: [{ version: '1.0.0', status: 'active', distTags: ['latest'] }],
    });
    const metadata = await runRegistry(testEnv, getPackageMetadata(fixture.normalizedName, 'full'));
    const body = expectRecord(metadata?.body);
    expect(body.readme).toBe('fixture readme');
    expect(body.readmeFilename).toBe('README.md');
  });

  it('composes full packuments with package README fallback when version README cannot be read', async () => {
    const fixture = await seedPackage({
      versions: [
        {
          version: '1.0.0',
          status: 'active',
          distTags: ['latest'],
          readme: 'unreadable version readme',
          readmeFilename: 'README.reject.md',
        },
      ],
    });
    const rejectingBucket = wrapBucketGet(testEnv.BUCKET, async (key, options) => {
      if (key.endsWith('/README.reject.md')) {
        throw new Error('README object cannot be read');
      }

      return options === undefined ? testEnv.BUCKET.get(key) : testEnv.BUCKET.get(key, options);
    });
    const rejectingEnv = { ...testEnv, BUCKET: rejectingBucket };
    const metadata = await runRegistry(
      rejectingEnv,
      getPackageMetadata(fixture.normalizedName, 'full'),
    );
    const body = expectRecord(metadata?.body);
    expect(body.readme).toBe('fixture readme');
    expect(body.readmeFilename).toBe('README.md');
  });

  it('composes full packuments with package README fallback when version README text cannot be read', async () => {
    const fixture = await seedPackage({
      versions: [
        {
          version: '1.0.0',
          status: 'active',
          distTags: ['latest'],
          readme: 'unreadable version readme',
          readmeFilename: 'README.text-reject.md',
        },
      ],
    });
    const rejectingTextBucket = wrapBucketGet(testEnv.BUCKET, async (key, options) => {
      const object =
        options === undefined
          ? await testEnv.BUCKET.get(key)
          : await testEnv.BUCKET.get(key, options);
      if (object !== null && 'body' in object && key.endsWith('/README.text-reject.md')) {
        return withFailingText(object, 'README object text cannot be read');
      }

      return object;
    });
    const rejectingEnv = { ...testEnv, BUCKET: rejectingTextBucket };
    const metadata = await runRegistry(
      rejectingEnv,
      getPackageMetadata(fixture.normalizedName, 'full'),
    );
    const body = expectRecord(metadata?.body);
    expect(body.readme).toBe('fixture readme');
    expect(body.readmeFilename).toBe('README.md');
  });

  it('composes abbreviated packuments without README fields when latest version has README metadata', async () => {
    const fixture = await seedPackage({
      versions: [
        {
          version: '1.0.0',
          status: 'active',
          distTags: ['latest'],
          readme: 'latest version readme',
          readmeFilename: 'README.version.md',
        },
      ],
    });
    const metadata = await runRegistry(
      testEnv,
      getPackageMetadata(fixture.normalizedName, 'abbreviated'),
    );
    const body = expectRecord(metadata?.body);
    expect(body).not.toHaveProperty('readme');
    expect(body).not.toHaveProperty('readmeFilename');
  });

  it('encodes reserved characters in composed tarball filename segments', async () => {
    const tarballName = 'fixture file?#%/name.tgz';
    const fixture = await seedPackage({
      versions: [
        {
          version: '1.0.0',
          status: 'active',
          distTags: ['latest'],
          tarballName,
        },
      ],
    });
    const metadata = await runRegistry(
      testEnv,
      getVersionMetadata(fixture.normalizedName, '1.0.0'),
    );
    const dist = expectRecord(expectRecord(metadata?.body).dist);
    expect(dist.tarball).toBe(
      `${testEnv.NPM_REGISTRY_PUBLIC_URL}/${encodeURIComponent(fixture.name)}/-/${encodeURIComponent(tarballName)}`,
    );
  });

  it('rejects malformed manifest JSON shapes', async () => {
    await expect(
      seedPackage({
        versions: [
          {
            version: '1.0.0',
            status: 'active',
            manifestJson: null,
          },
        ],
      }),
    ).rejects.toThrow(/CHECK constraint failed/i);

    await expect(
      seedPackage({
        versions: [
          {
            version: '1.1.0',
            status: 'active',
            manifestJson: [],
          },
        ],
      }),
    ).rejects.toThrow(/CHECK constraint failed/i);
  });

  it('rejects malformed abbreviated manifest JSON shapes', async () => {
    await expect(
      seedPackage({
        versions: [
          {
            version: '1.0.0',
            status: 'active',
            abbreviatedManifestJson: 'malformed-shape',
          },
        ],
      }),
    ).rejects.toThrow(/CHECK constraint failed/i);
  });

  it('composes active versions from valid manifest JSON shapes', async () => {
    const fixture = await seedPackage({
      versions: [
        {
          version: '1.2.0',
          status: 'active',
          distTags: ['stable'],
        },
      ],
    });
    const metadata = await runRegistry(testEnv, getPackageMetadata(fixture.normalizedName, 'full'));
    const body = expectRecord(metadata?.body);
    const versions = expectRecord(body.versions);
    const time = expectRecord(body.time);

    expect(Object.keys(versions)).toEqual(['1.2.0']);
    expect(body['dist-tags']).toEqual({ stable: '1.2.0' });
    expect(time).toHaveProperty('1.2.0');
  });

  it('composes abbreviated packuments from valid abbreviated manifest JSON shapes', async () => {
    const fixture = await seedPackage({
      versions: [
        {
          version: '1.1.0',
          status: 'active',
          distTags: ['next'],
        },
      ],
    });
    const metadata = await runRegistry(
      testEnv,
      getPackageMetadata(fixture.normalizedName, 'abbreviated'),
    );
    const body = expectRecord(metadata?.body);
    const versions = expectRecord(body.versions);
    expect(Object.keys(versions)).toEqual(['1.1.0']);
    expect(body['dist-tags']).toEqual({ next: '1.1.0' });
  });

  it('resolves version reads by dist-tag first, then active concrete versions', async () => {
    const fixture = await seedPackage({
      versions: [
        { version: 'latest', status: 'active' },
        { version: '1.0.0', status: 'active', distTags: ['latest'] },
        { version: '2.0.0', status: 'active' },
        { version: '3.0.0', status: 'yanked' },
      ],
    });
    const tagMetadata = await runRegistry(
      testEnv,
      getVersionMetadata(fixture.normalizedName, 'latest'),
    );
    const concreteMetadata = await runRegistry(
      testEnv,
      getVersionMetadata(fixture.normalizedName, '2.0.0'),
    );

    expect(expectRecord(tagMetadata?.body).version).toBe('1.0.0');
    expect(expectRecord(concreteMetadata?.body).version).toBe('2.0.0');
    await expect(
      runRegistry(testEnv, getVersionMetadata(fixture.normalizedName, 'beta')),
    ).resolves.toBeNull();
    await expect(
      runRegistry(testEnv, getVersionMetadata(fixture.normalizedName, '3.0.0')),
    ).resolves.toBeNull();
    await expect(
      runRegistry(testEnv, getVersionMetadata(fixture.normalizedName, 'missing')),
    ).resolves.toBeNull();
  });

  it('resolves tarball metadata only through active package versions', async () => {
    const fixture = await seedPackage({
      versions: [
        {
          version: '1.0.0',
          status: 'active',
          tarballName: 'active.tgz',
        },
        {
          version: '2.0.0',
          status: 'yanked',
          tarballName: 'inactive.tgz',
        },
      ],
    });
    const metadata = await runRegistry(
      testEnv,
      getTarballMetadata(fixture.normalizedName, 'active.tgz'),
    );
    expect(metadata).toEqual({
      packageName: fixture.name,
      visibility: 'private',
      version: '1.0.0',
      attachmentName: 'active.tgz',
      contentType: 'application/octet-stream',
      r2Key: fixture.r2Keys['1.0.0'],
      length: 1024,
      sha1: 'sha1-1.0.0',
      sha512Integrity: 'sha512-1.0.0',
    });
    await expect(
      runRegistry(testEnv, getTarballMetadata(fixture.normalizedName, 'inactive.tgz')),
    ).resolves.toBeNull();
    await expect(
      runRegistry(testEnv, getTarballMetadata(fixture.normalizedName, 'missing.tgz')),
    ).resolves.toBeNull();
    await expect(
      runRegistry(testEnv, getTarballMetadata('missing-package', 'active.tgz')),
    ).resolves.toBeNull();
  });

  it('serves a version-named tarball only from that version even when an older row shares the filename', async () => {
    const name = uniquePackageName('mismatch');
    const fixture = await seedPackage({
      name,
      versions: [
        { version: '1.0.0', status: 'active', tarballName: `${name}-2.0.0.tgz` },
        { version: '2.0.0', status: 'active' },
      ],
    });
    const metadata = await runRegistry(
      testEnv,
      getTarballMetadata(fixture.normalizedName, `${name}-2.0.0.tgz`),
    );
    expect(metadata?.version).toBe('2.0.0');
    expect(metadata?.r2Key).toBe(fixture.r2Keys['2.0.0']);
    await expect(
      runRegistry(testEnv, getTarballMetadata(fixture.normalizedName, `${name}-1.0.0.tgz`)),
    ).resolves.toBeNull();
  });
});

async function seedPackage(options: {
  name?: string;
  versions: Array<SeedVersion>;
}): Promise<SeededPackage> {
  const name = options.name ?? uniquePackageName('pkg');
  const normalizedName = name.toLowerCase();
  const scope = normalizedName.startsWith('@') ? normalizedName.split('/')[0] : null;
  const now = Math.floor(Date.now() / 1000);
  const latestVersion = options.versions.find((version) =>
    version.distTags?.includes('latest'),
  )?.version;

  await testEnv.DB.prepare(
    `
      INSERT INTO npm_packages (
        name,
        normalized_name,
        scope,
        description,
        readme,
        readme_filename,
        homepage,
        repository_json,
        keywords_json,
        license,
        author_json,
        maintainers_json,
        metadata_rev,
        created_at,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
  )
    .bind(
      normalizedName,
      normalizedName,
      scope,
      'fixture package',
      'fixture readme',
      'README.md',
      'https://example.com/fixture',
      JSON.stringify({ type: 'git', url: 'https://example.com/fixture.git' }),
      JSON.stringify(['fixture', 'registry']),
      'MIT',
      JSON.stringify({ name: 'Fixture Author' }),
      JSON.stringify([{ name: 'Registry Maintainer' }]),
      '1-0000000000000001',
      now,
      now + 60,
    )
    .run();

  const tarballs: Record<string, string> = {};
  const r2Keys: Record<string, string> = {};

  await Promise.all(
    options.versions.map(async (seedVersion, index) => {
      const status = seedVersion.status ?? 'active';
      const tarballName =
        seedVersion.tarballName ?? `${tarballSafeName(normalizedName)}-${seedVersion.version}.tgz`;
      const manifest = {
        name: normalizedName,
        version: seedVersion.version,
        description: `fixture ${seedVersion.version}`,
        dist: {
          tarball: `https://publisher.example/${seedVersion.version}.tgz`,
          shasum: `publisher-sha1-${seedVersion.version}`,
          integrity: `sha512-publisher-${seedVersion.version}`,
          unpackedSize: 42,
        },
      };
      const abbreviatedManifest = {
        name: normalizedName,
        version: seedVersion.version,
        dependencies: {
          'fixture-dependency': '^1.0.0',
        },
        dist: {
          tarball: `https://publisher.example/${seedVersion.version}.tgz`,
          integrity: `sha512-publisher-${seedVersion.version}`,
          unpackedSize: 42,
        },
      };
      const manifestJson =
        seedVersion.manifestJson === undefined ? manifest : seedVersion.manifestJson;
      const abbreviatedManifestJson =
        seedVersion.abbreviatedManifestJson === undefined
          ? abbreviatedManifest
          : seedVersion.abbreviatedManifestJson;
      const createdAt = now + index + 1;
      const readmeR2Key =
        seedVersion.readme === undefined
          ? null
          : `readmes/${normalizedName}/${seedVersion.version}/${seedVersion.readmeFilename ?? 'README.md'}`;
      if (readmeR2Key !== null) {
        await testEnv.BUCKET.put(readmeR2Key, seedVersion.readme ?? '', {
          httpMetadata: { contentType: 'text/markdown; charset=utf-8' },
        });
      }

      await testEnv.DB.prepare(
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
          readme_r2_key,
          readme_filename,
          readme_content_type,
          created_at,
          activated_at
        )
        VALUES (?, ?, ?, ?, ?, '[]', '{}', '{}', '{}', '{}', ?, ?, ?, ?, ?)
      `,
      )
        .bind(
          normalizedName,
          seedVersion.version,
          status,
          JSON.stringify(manifestJson),
          JSON.stringify(abbreviatedManifestJson),
          readmeR2Key,
          readmeR2Key === null ? null : (seedVersion.readmeFilename ?? 'README.md'),
          readmeR2Key === null ? null : 'text/markdown; charset=utf-8',
          createdAt,
          status === 'active' ? createdAt : null,
        )
        .run();

      await Promise.all(
        (seedVersion.distTags ?? []).map((tag) =>
          testEnv.DB.prepare(
            'INSERT INTO npm_dist_tags (package_name, tag, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
          )
            .bind(normalizedName, tag, seedVersion.version, createdAt, createdAt)
            .run(),
        ),
      );

      if (seedVersion.attachTarball !== false) {
        const r2Key = `tarballs/${normalizedName}/${seedVersion.version}/${tarballName}`;
        await testEnv.DB.prepare(
          `
          INSERT INTO npm_attachments (
            id,
            package_name,
            version,
            kind,
            attachment_name,
            content_type,
            r2_key,
            length,
            sha1,
            sha512_integrity,
            created_at
          )
          VALUES (?, ?, ?, 'tarball', ?, 'application/octet-stream', ?, ?, ?, ?, ?)
        `,
        )
          .bind(
            `attachment-${crypto.randomUUID()}`,
            normalizedName,
            seedVersion.version,
            tarballName,
            r2Key,
            1024,
            `sha1-${seedVersion.version}`,
            `sha512-${seedVersion.version}`,
            createdAt,
          )
          .run();

        tarballs[seedVersion.version] = tarballName;
        r2Keys[seedVersion.version] = r2Key;
      }
    }),
  );

  if (latestVersion !== undefined) {
    await testEnv.DB.prepare('UPDATE npm_packages SET latest_version = ? WHERE name = ?')
      .bind(latestVersion, normalizedName)
      .run();
  }

  return {
    name: normalizedName,
    normalizedName,
    tarballs,
    r2Keys,
  };
}

/**
 * Wraps an R2 bucket with a custom `get` handler while forwarding all other methods.
 */
function wrapBucketGet(
  bucket: R2Bucket,
  onGet: (key: string, options?: R2GetOptions) => Promise<R2Object | R2ObjectBody | null>,
): R2Bucket {
  async function getObject(key: string): Promise<R2ObjectBody | null>;
  async function getObject(
    key: string,
    options: R2GetOptions & { onlyIf: R2Conditional | Headers },
  ): Promise<R2Object | R2ObjectBody | null>;
  async function getObject(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null>;
  async function getObject(
    key: string,
    options?: R2GetOptions,
  ): Promise<R2Object | R2ObjectBody | null> {
    return onGet(key, options);
  }

  return {
    head: (key) => bucket.head(key),
    get: getObject,
    put: (key, value, options) => bucket.put(key, value, options),
    createMultipartUpload: (key, options) => bucket.createMultipartUpload(key, options),
    resumeMultipartUpload: (key, uploadId) => bucket.resumeMultipartUpload(key, uploadId),
    delete: (keys) => bucket.delete(keys),
    list: (options) => bucket.list(options),
  };
}

/**
 * Wraps an R2 object body so `text()` rejects with the given error message.
 */
function withFailingText(stored: R2ObjectBody, message: string): R2ObjectBody {
  return {
    key: stored.key,
    version: stored.version,
    size: stored.size,
    etag: stored.etag,
    httpEtag: stored.httpEtag,
    checksums: stored.checksums,
    uploaded: stored.uploaded,
    storageClass: stored.storageClass,
    writeHttpMetadata: (headers) => stored.writeHttpMetadata(headers),
    body: stored.body,
    bodyUsed: stored.bodyUsed,
    arrayBuffer: () => stored.arrayBuffer(),
    bytes: () => stored.bytes(),
    text: () => Promise.reject(new Error(message)),
    json: () => stored.json(),
    blob: () => stored.blob(),
  };
}

function expectRecord(value: unknown): JsonRecord {
  expect(isJsonRecord(value)).toBe(true);
  if (!isJsonRecord(value)) {
    throw new Error('Expected JSON record');
  }

  return value;
}

function tarballSafeName(packageName: string): string {
  return packageName.replaceAll(/[^a-z0-9.-]+/g, '-').replace(/^-+/, '');
}

function uniquePackageName(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

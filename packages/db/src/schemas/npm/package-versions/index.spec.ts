import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import {
  applySchemaMigrations,
  db,
  seedPackage,
  seedPackageVersion,
  seedToken,
  uniqueName,
} from '../../../test/test-utils.ts';
import { packageVersions } from './index.ts';

describe('package versions schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the package_versions table', () => {
    expect(packageVersions.tableName).toBe('npm_package_versions');
  });

  it('applies version metadata defaults', async () => {
    const version = await seedPackageVersion();
    const row = await runSql(
      Sql.first(
        {
          status: packageVersions.fields.status,
          manifestSummaryJson: packageVersions.fields.manifestSummaryJson,
          keywordsJson: packageVersions.fields.keywordsJson,
          dependenciesJson: packageVersions.fields.dependenciesJson,
          devDependenciesJson: packageVersions.fields.devDependenciesJson,
          peerDependenciesJson: packageVersions.fields.peerDependenciesJson,
          optionalDependenciesJson: packageVersions.fields.optionalDependenciesJson,
          createdAt: packageVersions.fields.createdAt,
        },
        db()`SELECT "npm_package_versions"."status",
  "npm_package_versions"."manifest_summary_json" AS "manifestSummaryJson",
  "npm_package_versions"."keywords_json" AS "keywordsJson",
  "npm_package_versions"."dependencies_json" AS "dependenciesJson",
  "npm_package_versions"."dev_dependencies_json" AS "devDependenciesJson",
  "npm_package_versions"."peer_dependencies_json" AS "peerDependenciesJson",
  "npm_package_versions"."optional_dependencies_json" AS "optionalDependenciesJson",
  "npm_package_versions"."created_at" AS "createdAt"
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${version.packageName}) AND ("npm_package_versions"."version" = ${version.version}))`,
      ),
    );
    expect(row).toMatchObject({
      status: 'publishing',
      manifestSummaryJson: '{}',
      keywordsJson: '[]',
      dependenciesJson: '{}',
      devDependenciesJson: '{}',
      peerDependenciesJson: '{}',
      optionalDependenciesJson: '{}',
      createdAt: expect.any(Number),
    });
  });

  it('stores manifest summary and README object metadata', async () => {
    const packageRow = await seedPackage({ name: 'pkg' });
    const version = '1.0.0';
    await runSql(
      db()`INSERT INTO "npm_package_versions" ${db().insert({
        packageName: packageRow.name,
        version,
        manifestJson: versionManifest(packageRow.name, version),
        abbreviatedManifestJson: abbreviatedVersionManifest(packageRow.name, version),
        manifestSummaryJson: JSON.stringify({
          homepage: 'https://example.test/pkg',
          type: 'module',
        }),
        readmeR2Key: 'packages/pkg/1.0.0/att/README.md',
        readmeFilename: 'README.md',
        readmeContentType: 'text/markdown; charset=utf-8',
        readmeLength: 18,
      })}`,
    );

    const row = await runSql(
      Sql.first(
        {
          manifestSummaryJson: packageVersions.fields.manifestSummaryJson,
          readmeR2Key: packageVersions.fields.readmeR2Key,
          readmeFilename: packageVersions.fields.readmeFilename,
          readmeContentType: packageVersions.fields.readmeContentType,
          readmeLength: packageVersions.fields.readmeLength,
        },
        db()`SELECT "npm_package_versions"."manifest_summary_json" AS "manifestSummaryJson",
  "npm_package_versions"."readme_r2_key" AS "readmeR2Key",
  "npm_package_versions"."readme_filename" AS "readmeFilename",
  "npm_package_versions"."readme_content_type" AS "readmeContentType",
  "npm_package_versions"."readme_length" AS "readmeLength"
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${packageRow.name}) AND ("npm_package_versions"."version" = ${version}))`,
      ),
    );
    expect(row?.manifestSummaryJson).toBe(
      JSON.stringify({
        homepage: 'https://example.test/pkg',
        type: 'module',
      }),
    );
    expect(row?.readmeR2Key).toBe('packages/pkg/1.0.0/att/README.md');
    expect(row?.readmeFilename).toBe('README.md');
    expect(row?.readmeContentType).toBe('text/markdown; charset=utf-8');
    expect(row?.readmeLength).toBe(18);
  });

  it('enforces package/version identity and JSON/status checks', async () => {
    const packageRow = await seedPackage();
    const version = '1.0.0';
    await seedPackageVersion({ packageName: packageRow.name, version });

    await expect(seedPackageVersion({ packageName: packageRow.name, version })).rejects.toThrow(
      expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }),
    );

    await expect(
      runSql(db()`INSERT INTO "npm_package_versions" ("package_name", "version", "status", "manifest_json", "abbreviated_manifest_json")
VALUES (${packageRow.name}, ${'1.0.1'}, ${'pending'}, ${versionManifest(packageRow.name, '1.0.1')}, ${abbreviatedVersionManifest(packageRow.name, '1.0.1')})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "npm_package_versions" ${db().insert({
          packageName: packageRow.name,
          version: '1.0.4',
          manifestJson: versionManifest(packageRow.name, '1.0.4'),
          abbreviatedManifestJson: abbreviatedVersionManifest(packageRow.name, '1.0.4'),
          manifestSummaryJson: 'not-json',
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "npm_package_versions" ${db().insert({
          packageName: packageRow.name,
          version: '1.0.5',
          manifestJson: versionManifest(packageRow.name, '1.0.5'),
          abbreviatedManifestJson: abbreviatedVersionManifest(packageRow.name, '1.0.5'),
          readmeLength: -1,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "npm_package_versions" ${db().insert({
          packageName: packageRow.name,
          version: '1.0.2',
          manifestJson: 'not-json',
          abbreviatedManifestJson: abbreviatedVersionManifest(packageRow.name, '1.0.2'),
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "npm_package_versions" ${db().insert({
          packageName: packageRow.name,
          version: '1.0.3',
          manifestJson: versionManifest(packageRow.name, '1.0.3'),
          abbreviatedManifestJson: abbreviatedVersionManifest(packageRow.name, '1.0.3'),
          npmUserJson: 'not-json',
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('requires manifest package and version fields to match the row identity', async () => {
    const packageRow = await seedPackage();
    await expect(
      runSql(
        db()`INSERT INTO "npm_package_versions" ${db().insert({
          packageName: packageRow.name,
          version: '1.1.0',
          manifestJson: JSON.stringify({ name: 'other-package', version: '1.1.0' }),
          abbreviatedManifestJson: abbreviatedVersionManifest(packageRow.name, '1.1.0'),
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "npm_package_versions" ${db().insert({
          packageName: packageRow.name,
          version: '1.1.1',
          manifestJson: versionManifest(packageRow.name, '1.1.1'),
          abbreviatedManifestJson: JSON.stringify({ name: packageRow.name, version: '9.9.9' }),
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "npm_package_versions" ${db().insert({
          packageName: packageRow.name,
          version: '1.1.2',
          manifestJson: JSON.stringify(null),
          abbreviatedManifestJson: abbreviatedVersionManifest(packageRow.name, '1.1.2'),
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('requires a package and cascades when the package is deleted', async () => {
    const packageRow = await seedPackage();
    const version = await seedPackageVersion({ packageName: packageRow.name });

    await expect(
      seedPackageVersion({ packageName: uniqueName('missing-package') }),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await runSql(db()`DELETE FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageRow.name}`);

    const row = await runSql(
      Sql.first(
        { version: packageVersions.fields.version },
        db()`SELECT "npm_package_versions"."version"
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${version.packageName}) AND ("npm_package_versions"."version" = ${version.version}))`,
      ),
    );
    expect(row).toBeUndefined();
  });

  it('sets the publisher token reference to null when the token is deleted', async () => {
    const token = await seedToken();
    const version = await seedPackageVersion({ publishedByTokenId: token.id });

    await runSql(db()`DELETE FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${token.id}`);

    const row = await runSql(
      Sql.first(
        { publishedByTokenId: packageVersions.fields.publishedByTokenId },
        db()`SELECT "npm_package_versions"."published_by_token_id" AS "publishedByTokenId"
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${version.packageName}) AND ("npm_package_versions"."version" = ${version.version}))`,
      ),
    );
    expect(row?.publishedByTokenId).toBeNull();
  });

  it('requires referenced publish attempts and nulls the reference when the attempt is deleted', async () => {
    const packageRow = await seedPackage();
    const attemptId = uniqueName('publish-attempt');

    await expect(
      runSql(
        db()`INSERT INTO "npm_package_versions" ${db().insert({
          packageName: packageRow.name,
          version: '1.2.0',
          manifestJson: versionManifest(packageRow.name, '1.2.0'),
          abbreviatedManifestJson: abbreviatedVersionManifest(packageRow.name, '1.2.0'),
          publishAttemptId: 'missing-attempt',
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await runSql(
      db()`INSERT INTO "npm_publish_attempts" ${db().insert({ id: attemptId, packageName: packageRow.name, version: '1.2.1' })}`,
    );
    await seedPackageVersion({
      packageName: packageRow.name,
      version: '1.2.1',
      publishAttemptId: attemptId,
    });
    await runSql(db()`DELETE FROM "npm_publish_attempts"
WHERE "npm_publish_attempts"."id" = ${attemptId}`);

    const row = await runSql(
      Sql.first(
        { publishAttemptId: packageVersions.fields.publishAttemptId },
        db()`SELECT "npm_package_versions"."publish_attempt_id" AS "publishAttemptId"
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${packageRow.name}) AND ("npm_package_versions"."version" = ${'1.2.1'}))`,
      ),
    );
    expect(row?.publishAttemptId).toBeNull();
  });
});

function versionManifest(packageName: string, version: string) {
  return JSON.stringify({
    name: packageName,
    version,
    dist: {
      tarball: tarballUrl(packageName, version),
      shasum: '0000000000000000000000000000000000000000',
      integrity: 'sha512-test',
    },
  });
}

function abbreviatedVersionManifest(packageName: string, version: string) {
  return JSON.stringify({
    name: packageName,
    version,
    dist: {
      tarball: tarballUrl(packageName, version),
      integrity: 'sha512-test',
    },
  });
}

function tarballUrl(packageName: string, version: string) {
  const encodedName = encodeURIComponent(packageName);
  const encodedFile = encodeURIComponent(`${version}.tgz`);
  return `https://registry.example/${encodedName}/-/${encodedFile}`;
}

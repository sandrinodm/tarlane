import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import {
  applySchemaMigrations,
  db,
  seedPackageVersion,
  uniqueName,
} from '../../../test/test-utils.ts';
import { attachments } from './index.ts';

describe('attachments schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the attachments table', () => {
    expect(attachments.tableName).toBe('npm_attachments');
  });

  it('applies attachment defaults', async () => {
    const version = await seedPackageVersion();
    const id = uniqueName('attachment');
    await runSql(
      db()`INSERT INTO "npm_attachments" ${db().insert({
        id,
        packageName: version.packageName,
        version: version.version,
        kind: 'tarball',
        attachmentName: 'package.tgz',
        r2Key: `r2-${id}`,
        length: 128,
        sha1: '0000000000000000000000000000000000000000',
        sha512Integrity: 'sha512-test',
      })}`,
    );

    const row = await runSql(
      Sql.first(
        {
          contentType: attachments.fields.contentType,
          createdAt: attachments.fields.createdAt,
        },
        db()`SELECT "npm_attachments"."content_type" AS "contentType", "npm_attachments"."created_at" AS "createdAt"
FROM "npm_attachments"
WHERE "npm_attachments"."id" = ${id}`,
      ),
    );
    expect(row).toMatchObject({
      contentType: 'application/octet-stream',
      createdAt: expect.any(Number),
    });
  });

  it('enforces unique R2 keys and package-facing attachment names', async () => {
    const version = await seedPackageVersion();
    const id = uniqueName('unique-attachment');
    const r2Key = `r2-${id}`;
    await runSql(
      db()`INSERT INTO "npm_attachments" ${db().insert({
        id,
        packageName: version.packageName,
        version: version.version,
        kind: 'tarball',
        attachmentName: 'package.tgz',
        r2Key,
        length: 128,
        sha1: '0000000000000000000000000000000000000000',
        sha512Integrity: 'sha512-test',
      })}`,
    );

    await expect(
      runSql(
        db()`INSERT INTO "npm_attachments" ${db().insert({
          id: `${id}-same-r2`,
          packageName: version.packageName,
          version: version.version,
          kind: 'signature',
          attachmentName: 'package.sig',
          r2Key,
          length: 64,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "npm_attachments" ${db().insert({
          id: `${id}-same-name`,
          packageName: version.packageName,
          version: version.version,
          kind: 'signature',
          attachmentName: 'package.tgz',
          r2Key: `${r2Key}-other`,
          length: 64,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('requires tarball digest metadata and one tarball per package version', async () => {
    const version = await seedPackageVersion();
    const id = uniqueName('tarball-invariant');
    await expect(
      runSql(
        db()`INSERT INTO "npm_attachments" ${db().insert({
          id: `${id}-missing-digest`,
          packageName: version.packageName,
          version: version.version,
          kind: 'tarball',
          attachmentName: 'missing-digest.tgz',
          r2Key: `r2-${id}-missing-digest`,
          length: 128,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await runSql(
      db()`INSERT INTO "npm_attachments" ${db().insert({
        id,
        packageName: version.packageName,
        version: version.version,
        kind: 'tarball',
        attachmentName: 'package.tgz',
        r2Key: `r2-${id}`,
        length: 128,
        sha1: '0000000000000000000000000000000000000000',
        sha512Integrity: 'sha512-test',
      })}`,
    );

    await expect(
      runSql(
        db()`INSERT INTO "npm_attachments" ${db().insert({
          id: `${id}-second`,
          packageName: version.packageName,
          version: version.version,
          kind: 'tarball',
          attachmentName: 'other.tgz',
          r2Key: `r2-${id}-second`,
          length: 128,
          sha1: '1111111111111111111111111111111111111111',
          sha512Integrity: 'sha512-test-2',
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('rejects invalid kinds, negative lengths, and missing package versions', async () => {
    const version = await seedPackageVersion();
    const id = uniqueName('bad-attachment');
    await expect(
      runSql(db()`INSERT INTO "npm_attachments" ("id", "package_name", "version", "kind", "attachment_name", "r2_key", "length")
VALUES (${`${id}-kind`}, ${version.packageName}, ${version.version}, ${'readme'}, ${'README.md'}, ${`r2-${id}-kind`}, ${1})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "npm_attachments" ${db().insert({
          id: `${id}-length`,
          packageName: version.packageName,
          version: version.version,
          kind: 'tarball',
          attachmentName: 'package.tgz',
          r2Key: `r2-${id}-length`,
          length: -1,
          sha1: '0000000000000000000000000000000000000000',
          sha512Integrity: 'sha512-test',
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "npm_attachments" ${db().insert({
          id: `${id}-missing-version`,
          packageName: version.packageName,
          version: uniqueName('missing-version'),
          kind: 'tarball',
          attachmentName: 'package.tgz',
          r2Key: `r2-${id}-missing-version`,
          length: 1,
          sha1: '0000000000000000000000000000000000000000',
          sha512Integrity: 'sha512-test',
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('cascades when the package version is deleted', async () => {
    const version = await seedPackageVersion();
    const id = uniqueName('cascade-attachment');
    await runSql(
      db()`INSERT INTO "npm_attachments" ${db().insert({
        id,
        packageName: version.packageName,
        version: version.version,
        kind: 'tarball',
        attachmentName: 'package.tgz',
        r2Key: `r2-${id}`,
        length: 128,
        sha1: '0000000000000000000000000000000000000000',
        sha512Integrity: 'sha512-test',
      })}`,
    );
    await runSql(db()`DELETE FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${version.packageName}) AND ("npm_package_versions"."version" = ${version.version}))`);

    const row = await runSql(
      Sql.first(
        { id: attachments.fields.id },
        db()`SELECT "npm_attachments"."id"
FROM "npm_attachments"
WHERE "npm_attachments"."id" = ${id}`,
      ),
    );
    expect(row).toBeUndefined();
  });
});

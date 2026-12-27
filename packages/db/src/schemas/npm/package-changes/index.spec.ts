import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { applySchemaMigrations, db, seedPackage } from '../../../test/test-utils.ts';
import { packageChanges } from './index.ts';

describe('package changes schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the npm_package_changes table', () => {
    expect(packageChanges.tableName).toBe('npm_package_changes');
  });

  it('records package inserts, revision updates, and deletes through triggers', async () => {
    const packageRow = await seedPackage();
    await runSql(db()`UPDATE "npm_packages" SET "metadata_rev" = ${'2-abc'}
WHERE "npm_packages"."name" = ${packageRow.name}`);
    await runSql(db()`UPDATE "npm_packages" SET "description" = ${'no rev change'}
WHERE "npm_packages"."name" = ${packageRow.name}`);
    await runSql(db()`DELETE FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageRow.name}`);

    const rows = await runSql(
      Sql.rows(
        {
          metadataRev: packageChanges.fields.metadataRev,
          deleted: packageChanges.fields.deleted,
        },
        db()`SELECT "npm_package_changes"."metadata_rev" AS "metadataRev", "npm_package_changes"."deleted"
FROM "npm_package_changes"
WHERE "npm_package_changes"."package_name" = ${packageRow.name}
ORDER BY "npm_package_changes"."seq"`,
      ),
    );
    expect(rows).toEqual([
      { metadataRev: '0-0000000000000000', deleted: 0 },
      { metadataRev: '2-abc', deleted: 0 },
      { metadataRev: '2-abc', deleted: 1 },
    ]);
  });

  it('copies change events only when they belong to the new revision', async () => {
    const packageRow = await seedPackage();
    await runSql(db()`UPDATE "npm_packages" SET "metadata_rev" = ${'1-aaa'}, "change_event" = ${'package:publish'}, "change_json" = ${'{"version":"1.0.0"}'}, "change_event_rev" = ${'1-aaa'}
WHERE "npm_packages"."name" = ${packageRow.name}`);
    await runSql(db()`UPDATE "npm_packages" SET "metadata_rev" = ${'2-bbb'}
WHERE "npm_packages"."name" = ${packageRow.name}`);

    const rows = await runSql(
      Sql.rows(
        {
          metadataRev: packageChanges.fields.metadataRev,
          changeEvent: packageChanges.fields.changeEvent,
          changeJson: packageChanges.fields.changeJson,
        },
        db()`SELECT "npm_package_changes"."metadata_rev" AS "metadataRev", "npm_package_changes"."change_event" AS "changeEvent", "npm_package_changes"."change_json" AS "changeJson"
FROM "npm_package_changes"
WHERE "npm_package_changes"."package_name" = ${packageRow.name}
ORDER BY "npm_package_changes"."seq"`,
      ),
    );
    expect(rows.slice(1)).toEqual([
      { metadataRev: '1-aaa', changeEvent: 'package:publish', changeJson: '{"version":"1.0.0"}' },
      { metadataRev: '2-bbb', changeEvent: null, changeJson: null },
    ]);
  });
});

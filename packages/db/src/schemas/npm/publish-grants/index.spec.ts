import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import {
  applySchemaMigrations,
  db,
  seedOrganization,
  seedPackage,
  seedUser,
} from '../../../test/test-utils.ts';
import { publishGrants } from './index.ts';

/**
 * Generates a grant id for schema tests.
 */
function grantId() {
  return `pgr_${crypto.randomUUID().replaceAll('-', '').slice(0, 21)}`;
}

describe('publish grants schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the npm_publish_grants table', () => {
    expect(publishGrants.tableName).toBe('npm_publish_grants');
  });

  it('stores package and organization grants', async () => {
    const user = await seedUser();
    const pkg = await seedPackage();
    const organization = await seedOrganization();

    await runSql(
      db()`INSERT INTO "npm_publish_grants" ${db().insert({ id: grantId(), userId: user.id, packageName: pkg.name })}`,
    );
    await runSql(
      db()`INSERT INTO "npm_publish_grants" ${db().insert({ id: grantId(), userId: user.id, organizationId: organization.id })}`,
    );

    const rows = await runSql(
      Sql.readRows(
        publishGrants,
        db()`SELECT *
FROM "npm_publish_grants"
WHERE "npm_publish_grants"."user_id" = ${user.id}`,
      ),
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => typeof row.createdAt === 'number')).toBe(true);
  });

  it('defaults to the maintainer role and accepts owners only as the other role', async () => {
    const user = await seedUser();
    const pkg = await seedPackage();
    const owned = await seedPackage();
    const id = grantId();
    await runSql(
      db()`INSERT INTO "npm_publish_grants" ${db().insert({ id, userId: user.id, packageName: pkg.name })}`,
    );
    await runSql(
      db()`INSERT INTO "npm_publish_grants" ${db().insert({ id: grantId(), userId: user.id, packageName: owned.name, role: 'owner' })}`,
    );

    const row = await runSql(
      Sql.first(
        { role: publishGrants.fields.role },
        db()`SELECT "npm_publish_grants"."role"
FROM "npm_publish_grants"
WHERE "npm_publish_grants"."id" = ${id}`,
      ),
    );
    expect(row?.role).toBe('maintainer');
    await expect(
      runSql(db()`INSERT INTO "npm_publish_grants" ("id", "user_id", "package_name", "role")
VALUES (${grantId()}, ${user.id}, ${(await seedPackage()).name}, ${'admin'})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('requires exactly one target', async () => {
    const user = await seedUser();
    const pkg = await seedPackage();
    const organization = await seedOrganization();

    await expect(
      runSql(
        db()`INSERT INTO "npm_publish_grants" ${db().insert({ id: grantId(), userId: user.id })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await expect(
      runSql(
        db()`INSERT INTO "npm_publish_grants" ${db().insert({
          id: grantId(),
          userId: user.id,
          packageName: pkg.name,
          organizationId: organization.id,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('rejects duplicate grants for the same user and target', async () => {
    const user = await seedUser();
    const pkg = await seedPackage();
    await runSql(
      db()`INSERT INTO "npm_publish_grants" ${db().insert({ id: grantId(), userId: user.id, packageName: pkg.name })}`,
    );

    await expect(
      runSql(
        db()`INSERT INTO "npm_publish_grants" ${db().insert({ id: grantId(), userId: user.id, packageName: pkg.name })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('cascades with the user and the package', async () => {
    const user = await seedUser();
    const pkg = await seedPackage();
    const other = await seedUser();
    await runSql(
      db()`INSERT INTO "npm_publish_grants" ${db().insert({ id: grantId(), userId: user.id, packageName: pkg.name })}`,
    );
    await runSql(
      db()`INSERT INTO "npm_publish_grants" ${db().insert({ id: grantId(), userId: other.id, packageName: pkg.name })}`,
    );

    await runSql(db()`DELETE FROM "users"
WHERE "users"."id" = ${user.id}`);
    expect(
      await runSql(
        Sql.readRows(
          publishGrants,
          db()`SELECT *
FROM "npm_publish_grants"
WHERE "npm_publish_grants"."user_id" = ${user.id}`,
        ),
      ),
    ).toHaveLength(0);

    await runSql(db()`DELETE FROM "npm_packages"
WHERE "npm_packages"."name" = ${pkg.name}`);
    expect(
      await runSql(
        Sql.readRows(
          publishGrants,
          db()`SELECT *
FROM "npm_publish_grants"
WHERE "npm_publish_grants"."user_id" = ${other.id}`,
        ),
      ),
    ).toHaveLength(0);
  });
});

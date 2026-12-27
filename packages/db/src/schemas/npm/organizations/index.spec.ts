import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import {
  applySchemaMigrations,
  db,
  seedOrganization,
  seedPackage,
  uniqueName,
} from '../../../test/test-utils.ts';
import { packages } from '../packages/index.ts';
import { organizations } from './index.ts';

describe('organizations schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the organizations table', () => {
    expect(organizations.tableName).toBe('npm_organizations');
  });

  it('applies organization defaults', async () => {
    const slug = uniqueName('acme').replaceAll('-', '').toLowerCase();
    const id = uniqueName('orgid');
    await runSql(
      db()`INSERT INTO "npm_organizations" ${db().insert({
        id,
        slug,
        scope: `@${slug}`,
        displayName: slug,
      })}`,
    );

    const row = await runSql(
      Sql.first(
        {
          id: organizations.fields.id,
          slug: organizations.fields.slug,
          scope: organizations.fields.scope,
          displayName: organizations.fields.displayName,
          description: organizations.fields.description,
          status: organizations.fields.status,
          createdAt: organizations.fields.createdAt,
          updatedAt: organizations.fields.updatedAt,
        },
        db()`SELECT "npm_organizations"."id",
  "npm_organizations"."slug",
  "npm_organizations"."scope",
  "npm_organizations"."display_name" AS "displayName",
  "npm_organizations"."description",
  "npm_organizations"."status",
  "npm_organizations"."created_at" AS "createdAt",
  "npm_organizations"."updated_at" AS "updatedAt"
FROM "npm_organizations"
WHERE "npm_organizations"."id" = ${id}`,
      ),
    );
    expect(row).toMatchObject({
      id,
      slug,
      scope: `@${slug}`,
      displayName: slug,
      description: null,
      status: 'active',
      createdAt: expect.any(Number),
      updatedAt: expect.any(Number),
    });
  });

  it('enforces unique lowercase slugs, matching scopes, and supported statuses', async () => {
    const slug = uniqueName('org').replaceAll('-', '').toLowerCase();
    await seedOrganization({ slug });

    await expect(seedOrganization({ slug })).rejects.toThrow(
      expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }),
    );
    await expect(
      runSql(
        db()`INSERT INTO "npm_organizations" ${db().insert({
          id: uniqueName('orgid'),
          slug: slug.toUpperCase(),
          scope: `@${slug}`,
          displayName: slug,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await expect(
      runSql(
        db()`INSERT INTO "npm_organizations" ${db().insert({
          id: uniqueName('orgid'),
          slug: '',
          scope: '@',
          displayName: slug,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await expect(
      runSql(
        db()`INSERT INTO "npm_organizations" ${db().insert({
          id: uniqueName('orgid'),
          slug: '.hidden',
          scope: '@.hidden',
          displayName: slug,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await expect(
      runSql(
        db()`INSERT INTO "npm_organizations" ${db().insert({
          id: uniqueName('orgid'),
          slug: 'bad scope',
          scope: '@bad scope',
          displayName: slug,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await expect(
      runSql(
        db()`INSERT INTO "npm_organizations" ${db().insert({
          id: uniqueName('orgid'),
          slug: `${slug}x`,
          scope: `@${slug}`,
          displayName: slug,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await expect(
      runSql(db()`INSERT INTO "npm_organizations" ("id", "slug", "scope", "display_name", "status")
VALUES (${uniqueName('orgid')}, ${`${slug}y`}, ${`@${slug}y`}, ${slug}, ${'disabled'})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('links packages to organizations and clears ownership when an organization is deleted', async () => {
    const organization = await seedOrganization();
    const packageRow = await seedPackage({
      name: `${organization.scope}/widget`,
      normalizedName: `${organization.scope}/widget`,
      scope: organization.scope,
      organizationId: organization.id,
    });
    const linked = await runSql(
      Sql.first(
        { organizationId: packages.fields.organizationId },
        db()`SELECT "npm_packages"."organization_id" AS "organizationId"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageRow.name}`,
      ),
    );
    expect(linked).toEqual({ organizationId: organization.id });

    await runSql(db()`DELETE FROM "npm_organizations"
WHERE "npm_organizations"."id" = ${organization.id}`);

    const unlinked = await runSql(
      Sql.first(
        { organizationId: packages.fields.organizationId },
        db()`SELECT "npm_packages"."organization_id" AS "organizationId"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageRow.name}`,
      ),
    );
    expect(unlinked).toEqual({ organizationId: null });
  });
});

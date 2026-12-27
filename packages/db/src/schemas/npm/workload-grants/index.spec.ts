import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import {
  applySchemaMigrations,
  db,
  seedOrganization,
  seedPackage,
  seedToken,
  seedUser,
  seedWorkload,
  seedWorkloadGrant,
  uniqueName,
} from '../../../test/test-utils.ts';
import { auditLogs } from '../../audit-logs/index.ts';
import { grantUpdateAuditSelect, npmWorkloadGrants, workloadPermissions } from './index.ts';

/**
 * Generates a prefixed workload grant id for schema tests.
 */
function grantId() {
  return `wg_${crypto.randomUUID().replaceAll('-', '').slice(0, 21)}`;
}

describe('npm workload grants schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the npm_workload_grants table and exposes the permission list', () => {
    expect(npmWorkloadGrants.tableName).toBe('npm_workload_grants');
    expect(workloadPermissions).toEqual(['read', 'publish']);
  });

  it('stores package and organization grants with defaults', async () => {
    const workload = await seedWorkload();
    const pkg = await seedPackage();
    const organization = await seedOrganization();
    const readId = grantId();
    await runSql(
      db()`INSERT INTO "npm_workload_grants" ${db().insert({ id: readId, workloadId: workload.id, packageName: pkg.name, permission: 'read' })}`,
    );
    await seedWorkloadGrant({ workloadId: workload.id, organizationId: organization.id });

    const read = await runSql(
      Sql.readFirst(
        npmWorkloadGrants,
        db()`SELECT *
FROM "npm_workload_grants"
WHERE "npm_workload_grants"."id" = ${readId}`,
      ),
    );
    expect(read).toMatchObject({
      organizationId: null,
      allowPublish: 0,
      allowStage: 0,
      allowDistTag: 0,
      grantedByUserId: null,
      grantedByTokenId: null,
      createdAt: expect.any(Number),
      updatedAt: expect.any(Number),
    });
    const rows = await runSql(
      Sql.readRows(
        npmWorkloadGrants,
        db()`SELECT *
FROM "npm_workload_grants"
WHERE "npm_workload_grants"."workload_id" = ${workload.id}`,
      ),
    );
    expect(rows).toHaveLength(2);
  });

  it('rejects unknown permissions', async () => {
    const workload = await seedWorkload();
    const pkg = await seedPackage();
    await expect(
      runSql(db()`INSERT INTO "npm_workload_grants" ("id", "workload_id", "package_name", "permission")
VALUES (${grantId()}, ${workload.id}, ${pkg.name}, ${'manage'})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('keeps read grants free of npm actions', async () => {
    await seedWorkloadGrant({ permission: 'read' });
    await expect(seedWorkloadGrant({ permission: 'read', allowPublish: true })).rejects.toThrow(
      expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }),
    );
    await expect(seedWorkloadGrant({ permission: 'read', allowStage: true })).rejects.toThrow(
      expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }),
    );
    await expect(seedWorkloadGrant({ permission: 'read', allowDistTag: true })).rejects.toThrow(
      expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }),
    );
  });

  it('requires at least one npm action on publish grants', async () => {
    await expect(
      seedWorkloadGrant({
        permission: 'publish',
        allowPublish: false,
        allowStage: false,
        allowDistTag: false,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await seedWorkloadGrant({
      permission: 'publish',
      allowPublish: false,
      allowStage: true,
      allowDistTag: false,
    });
    await seedWorkloadGrant({
      permission: 'publish',
      allowPublish: false,
      allowStage: false,
      allowDistTag: true,
    });
    await seedWorkloadGrant({
      permission: 'publish',
      allowPublish: true,
      allowStage: true,
      allowDistTag: true,
    });
  });

  it('rejects action flags other than 0 and 1', async () => {
    const workload = await seedWorkload();
    const pkg = await seedPackage();
    await expect(
      runSql(
        db()`INSERT INTO "npm_workload_grants" ${db().insert({
          id: grantId(),
          workloadId: workload.id,
          packageName: pkg.name,
          permission: 'publish',
          allowPublish: 2,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('requires exactly one target', async () => {
    const workload = await seedWorkload();
    const pkg = await seedPackage();
    const organization = await seedOrganization();

    await expect(
      runSql(
        db()`INSERT INTO "npm_workload_grants" ${db().insert({ id: grantId(), workloadId: workload.id, permission: 'read' })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await expect(
      seedWorkloadGrant({
        workloadId: workload.id,
        packageName: pkg.name,
        organizationId: organization.id,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('requires existing workloads, packages, and organizations', async () => {
    await expect(seedWorkloadGrant({ workloadId: 'wl_missing' })).rejects.toThrow(
      expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }),
    );
    await expect(seedWorkloadGrant({ packageName: 'missing-package' })).rejects.toThrow(
      expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }),
    );
    await expect(seedWorkloadGrant({ organizationId: 'org_missing' })).rejects.toThrow(
      expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }),
    );
  });

  it('allows one grant per workload and target', async () => {
    const workload = await seedWorkload();
    const other = await seedWorkload();
    const pkg = await seedPackage();
    const organization = await seedOrganization();
    await seedWorkloadGrant({ workloadId: workload.id, packageName: pkg.name });
    await seedWorkloadGrant({ workloadId: workload.id, organizationId: organization.id });

    await expect(
      seedWorkloadGrant({ workloadId: workload.id, packageName: pkg.name, permission: 'read' }),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await expect(
      seedWorkloadGrant({
        workloadId: workload.id,
        organizationId: organization.id,
        permission: 'read',
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await seedWorkloadGrant({ workloadId: other.id, packageName: pkg.name });
    await seedWorkloadGrant({ workloadId: other.id, organizationId: organization.id });
  });

  it('cascades with the workload, the package, and the organization', async () => {
    const workload = await seedWorkload();
    const pkg = await seedPackage();
    const organization = await seedOrganization();
    const viaWorkload = await seedWorkloadGrant({ workloadId: workload.id });
    const viaPackage = await seedWorkloadGrant({ packageName: pkg.name });
    const viaOrganization = await seedWorkloadGrant({ organizationId: organization.id });

    await runSql(db()`DELETE FROM "workloads"
WHERE "workloads"."id" = ${workload.id}`);
    await runSql(db()`DELETE FROM "npm_packages"
WHERE "npm_packages"."name" = ${pkg.name}`);
    await runSql(db()`DELETE FROM "npm_organizations"
WHERE "npm_organizations"."id" = ${organization.id}`);

    await Promise.all(
      [viaWorkload, viaPackage, viaOrganization].map(async (grant) => {
        expect(
          await runSql(
            Sql.readFirst(
              npmWorkloadGrants,
              db()`SELECT *
FROM "npm_workload_grants"
WHERE "npm_workload_grants"."id" = ${grant.id}`,
            ),
          ),
        ).toBeUndefined();
      }),
    );
  });

  it('nulls the granting user and token when they are deleted', async () => {
    const user = await seedUser();
    const token = await seedToken();
    const grant = await seedWorkloadGrant({ grantedByUserId: user.id, grantedByTokenId: token.id });

    await runSql(db()`DELETE FROM "users"
WHERE "users"."id" = ${user.id}`);
    await runSql(db()`DELETE FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${token.id}`);

    const row = await runSql(
      Sql.first(
        {
          grantedByUserId: npmWorkloadGrants.fields.grantedByUserId,
          grantedByTokenId: npmWorkloadGrants.fields.grantedByTokenId,
        },
        db()`SELECT "npm_workload_grants"."granted_by_user_id" AS "grantedByUserId", "npm_workload_grants"."granted_by_token_id" AS "grantedByTokenId"
FROM "npm_workload_grants"
WHERE "npm_workload_grants"."id" = ${grant.id}`,
      ),
    );
    expect(row).toEqual({ grantedByUserId: null, grantedByTokenId: null });
  });

  it('fills in the audit log defaults a grant update row leaves out', async () => {
    const workload = await seedWorkload();
    const pkg = await seedPackage();
    const grant = await seedWorkloadGrant({ workloadId: workload.id, packageName: pkg.name });
    const id = uniqueName('evt');
    await runSql(
      db()`INSERT INTO "audit_logs" ${grantUpdateAuditSelect({ id, eventType: 'workload.grant.update' }, grant.id)}`,
    );

    const row = await runSql(
      Sql.readFirst(auditLogs, db()`SELECT * FROM "audit_logs" WHERE "id" = ${id}`),
    );
    expect(row).toMatchObject({
      actorType: 'system',
      actorUserId: null,
      createdAt: expect.any(Number),
    });
    expect(row?.payloadJson).toContain('"previous":{"permission":"publish"');
  });
});

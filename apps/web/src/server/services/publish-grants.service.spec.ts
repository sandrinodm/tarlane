import type { PackageRole } from '@tarlane/db';
import type { DatabaseClient } from '@tarlane/db/d1';
import type { Fragment } from '@tarlane/db/sql';

import { runRaw, runWithClient, testServices } from '@/test/runtime.ts';
import { sql } from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { Cause, Effect, Layer, Schema } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import type { RegistryManagementFixture } from '../../test/test-utils.ts';
import type { NpmGrantTarget, PublishTarget, RoleSubject } from './publish-grants.service.ts';

import {
  createRegistryManagementFixture,
  seedRegistryPackage,
  seedRegistryUser,
} from '../../test/test-utils.ts';
import { toThrown } from '../runtime/thrown.server.ts';
import {
  buildGrantAuditRow,
  packageRoleRequiredMessage,
  PUBLISH_ACCESS_REQUIRED_MESSAGE,
  PUBLISH_GRANT_ARCHIVED_MESSAGE,
  PUBLISH_GRANT_SELF_GRANT_MESSAGE,
  publishGrantConflictMessage,
  PublishGrantError,
  publishGrantPermissionMessage,
  PublishGrants,
  scopeOfPackageName,
} from './publish-grants.service.ts';

const parseJsonObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

/**
 * Throws unless a member's grants allow a publish token for the target.
 */
function assertMemberCanPublishTo(db: DatabaseClient, userId: string, target: PublishTarget) {
  return runWithClient(
    db,
    PublishGrants.use((grants) => grants.assertMemberCanPublishTo(userId, target)),
    PublishGrants.layer,
  );
}

/**
 * Resolves the effective role of a user on a package.
 */
function resolvePackageRole(db: DatabaseClient, user: RoleSubject, packageName: string) {
  return runWithClient(
    db,
    PublishGrants.use((grants) => grants.resolvePackageRole(user, packageName)),
    PublishGrants.layer,
  );
}

/**
 * Throws unless the user is an administrator or holds at least the required role on the package.
 */
function assertPackageRole(
  db: DatabaseClient,
  user: RoleSubject,
  packageName: string,
  required: PackageRole,
) {
  return runWithClient(
    db,
    PublishGrants.use((grants) => grants.assertPackageRole(user, packageName, required)),
    PublishGrants.layer,
  );
}

/**
 * Whether the actor may add, change, or remove access grants on a package or organization.
 */
function canManageNpmTarget(db: DatabaseClient, actor: RoleSubject, target: NpmGrantTarget) {
  return runWithClient(
    db,
    PublishGrants.use((grants) => grants.canManageNpmTarget(actor, target)),
    PublishGrants.layer,
  );
}

/**
 * Loads the grants matching a condition, with the details their audit events name.
 */
function loadGrantsForAudit(db: DatabaseClient, condition: Fragment) {
  return runWithClient(
    db,
    PublishGrants.use((grants) => grants.loadGrantsForAudit(condition)),
    PublishGrants.layer,
  );
}

describe('publish grant messages', () => {
  // Expected strings were produced by constructing the error classes these builders replace.
  it('keeps the texts of the error classes the builders replace', () => {
    expect(PUBLISH_ACCESS_REQUIRED_MESSAGE).toBe(
      'You can only create publish tokens for packages you have publish access to.',
    );
    expect(PUBLISH_GRANT_SELF_GRANT_MESSAGE).toBe(
      "You can't grant access to yourself; ask another owner or an administrator.",
    );
    expect(PUBLISH_GRANT_ARCHIVED_MESSAGE).toBe(
      "Archived organizations can't receive new access grants.",
    );
    expect(packageRoleRequiredMessage('owner')).toBe(
      'This action requires an administrator or an owner of this package.',
    );
    expect(packageRoleRequiredMessage('maintainer')).toBe(
      'This action requires an administrator or a maintainer of this package.',
    );
    expect(publishGrantPermissionMessage('package')).toBe(
      'Only administrators and owners of this package can manage its access.',
    );
    expect(publishGrantPermissionMessage('organization')).toBe(
      'Only administrators and owners of this organization can manage its access.',
    );
    expect(publishGrantConflictMessage('a@b.c', 'owner')).toBe(
      'a@b.c already has owner access; change the role instead.',
    );
    expect(publishGrantConflictMessage('a@b.c', 'maintainer')).toBe(
      'a@b.c already has maintainer access; change the role instead.',
    );
  });

  it('reaches the browser as a plain error with the same message', () => {
    const error = new PublishGrantError({
      reason: 'conflict',
      message: publishGrantConflictMessage('a@b.c', 'owner'),
    });
    expect(error.clientFacing).toBe(true);
    expect(error.reason).toBe('conflict');
    expect(toThrown(Cause.fail(error))).toEqual(
      new Error('a@b.c already has owner access; change the role instead.'),
    );
  });
});

describe('publish grant pure helpers', () => {
  it('reads the lowercase scope of a scoped package name', () => {
    expect(scopeOfPackageName('@Acme/widget')).toBe('@acme');
    expect(scopeOfPackageName('@acme')).toBeNull();
    expect(scopeOfPackageName('widget')).toBeNull();
  });

  it('builds grant audit rows with the given or a generated id', () => {
    const grant = {
      id: 'pgr_1',
      userId: 'u1',
      userEmail: 'u1@example.com',
      packageName: '@acme/widget',
      organizationId: null,
      organizationScope: null,
      role: 'owner' as const,
    };
    const input = {
      eventType: 'npm.publish_grant.create',
      actor: { userId: 'a', label: 'a@example.com' },
      grant,
      now: 5,
    };
    const fixed = buildGrantAuditRow({
      ...input,
      id: 'evt_fixed',
      extraPayload: { previousRole: 'maintainer' },
    });
    expect(fixed).toMatchObject({
      id: 'evt_fixed',
      eventType: 'npm.publish_grant.create',
      actorType: 'user',
      actorUserId: 'a',
      actorLabel: 'a@example.com',
      targetType: 'artifact',
      targetId: '@acme/widget',
      artifactKind: 'npm_package',
      artifactName: '@acme/widget',
      createdAt: 5,
    });
    expect(parseJsonObject(fixed.payloadJson ?? '{}')).toEqual({
      grantId: 'pgr_1',
      memberUserId: 'u1',
      memberEmail: 'u1@example.com',
      packageName: '@acme/widget',
      organizationId: null,
      organizationScope: null,
      role: 'owner',
      previousRole: 'maintainer',
    });
  });
});

const makeMember = (id: string) => ({ id, role: 'member' as const });

describe('publish grants service', () => {
  let fixture: RegistryManagementFixture;
  const admin = { id: 'admin-a', role: 'admin' as const };
  /**
   * Runs a service effect against the fixture database.
   */
  const run = <A, E>(effect: Effect.Effect<A, E, PublishGrants>) =>
    runRaw(effect, PublishGrants.layer.pipe(Layer.provide(testServices({ db: fixture.db }))));
  const roleDenial = (
    user: { id: string; role: 'admin' | 'member' },
    required: 'owner' | 'maintainer',
  ) =>
    run(
      PublishGrants.use((grants) => grants.assertPackageRole(user, '@acme/widget', required)).pipe(
        Effect.match({ onSuccess: () => null, onFailure: (error) => error }),
      ),
    );
  const publishDenial = (userId: string, target: PublishTarget) =>
    run(
      PublishGrants.use((grants) => grants.assertMemberCanPublishTo(userId, target)).pipe(
        Effect.match({ onSuccess: () => null, onFailure: (error) => error }),
      ),
    );

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    await Promise.all(
      ['admin-a', 'pkg-owner', 'org-owner', 'maint', 'org-maint', 'other'].map((id) =>
        seedRegistryUser(fixture.db, {
          id,
          email: `${id}@example.com`,
          role: id === 'admin-a' ? 'admin' : 'member',
        }),
      ),
    );

    await runSql(
      fixture.db`INSERT INTO "npm_organizations" ${fixture.db.insert({
        id: 'org-acme',
        slug: 'acme',
        scope: '@acme',
        displayName: 'Acme',
        createdAt: 1,
        updatedAt: 1,
      })}`,
    );
    await seedRegistryPackage(fixture.db, { packageName: '@acme/widget', scope: '@acme' });
    await seedRegistryPackage(fixture.db, { packageName: '@acme/other', scope: '@acme' });
    const grants = [
      ['g1', 'pkg-owner', '@acme/widget', null, 'owner'],
      ['g2', 'org-owner', null, 'org-acme', 'owner'],
      ['g3', 'maint', '@acme/widget', null, 'maintainer'],
      ['g4', 'org-maint', null, 'org-acme', 'maintainer'],
    ] as const;
    await Promise.all(
      grants.map(([id, userId, packageName, organizationId, role]) =>
        runSql(
          fixture.db`INSERT INTO "npm_publish_grants" ${fixture.db.insert({ id, userId, packageName, organizationId, role })}`,
        ),
      ),
    );
  });

  afterEach(() => {
    fixture.close();
  });

  it('resolves the strongest role on a package, directly or through the organization', async () => {
    const roles = await run(
      Effect.gen(function* () {
        const grants = yield* PublishGrants;
        return {
          direct: yield* grants.getPackageGrantRole('pkg-owner', '@acme/widget'),
          viaOrg: yield* grants.getPackageGrantRole('org-owner', '@acme/anything'),
          maintainer: yield* grants.getPackageGrantRole('maint', '@acme/widget'),
          orgMaintainer: yield* grants.getPackageGrantRole('org-maint', '@acme/widget'),
          none: yield* grants.getPackageGrantRole('other', '@acme/widget'),
          unscoped: yield* grants.getPackageGrantRole('org-owner', 'solo'),
          organization: yield* grants.getOrganizationGrantRole('org-owner', '@ACME'),
          noOrganization: yield* grants.getOrganizationGrantRole('pkg-owner', '@acme'),
        };
      }),
    );
    expect(roles).toEqual({
      direct: 'owner',
      viaOrg: 'owner',
      maintainer: 'maintainer',
      orgMaintainer: 'maintainer',
      none: null,
      unscoped: null,
      organization: 'owner',
      noOrganization: null,
    });
  });

  it('resolves administrators to admin without reading grants', async () => {
    const before = fixture.sqlStatements.length;

    await expect(
      run(PublishGrants.use((grants) => grants.resolvePackageRole(admin, '@acme/widget'))),
    ).resolves.toBe('admin');
    expect(fixture.sqlStatements.slice(before)).toEqual([]);
    await expect(
      run(
        PublishGrants.use((grants) =>
          grants.resolvePackageRole(makeMember('maint'), '@acme/widget'),
        ),
      ),
    ).resolves.toBe('maintainer');
    await expect(
      run(
        PublishGrants.use((grants) =>
          grants.resolvePackageRole(makeMember('other'), '@acme/widget'),
        ),
      ),
    ).resolves.toBeNull();
  });

  it('requires the package role an action needs', async () => {
    expect(await roleDenial(admin, 'owner')).toBeNull();
    expect(await roleDenial(makeMember('pkg-owner'), 'owner')).toBeNull();
    expect(await roleDenial(makeMember('org-owner'), 'owner')).toBeNull();
    expect(await roleDenial(makeMember('maint'), 'maintainer')).toBeNull();
    expect(await roleDenial(makeMember('maint'), 'owner')).toMatchObject({
      _tag: 'PublishGrantError',
      reason: 'package_role_required',
      message: 'This action requires an administrator or an owner of this package.',
    });
    expect(await roleDenial(makeMember('other'), 'maintainer')).toMatchObject({
      reason: 'package_role_required',
      message: 'This action requires an administrator or a maintainer of this package.',
    });
  });

  it('allows a member to publish only to targets their grants cover', async () => {
    const refused = {
      _tag: 'PublishGrantError',
      reason: 'publish_access_required',
      message: PUBLISH_ACCESS_REQUIRED_MESSAGE,
    };

    expect(
      await publishDenial('maint', { scopeType: 'package', scopeTarget: '@acme/widget' }),
    ).toBeNull();
    expect(
      await publishDenial('org-maint', { scopeType: 'package', scopeTarget: '@acme/other' }),
    ).toBeNull();
    expect(
      await publishDenial('org-maint', { scopeType: 'organization', scopeTarget: '@ACME' }),
    ).toBeNull();
    expect(
      await publishDenial('other', { scopeType: 'package', scopeTarget: '@acme/widget' }),
    ).toMatchObject(refused);
    expect(
      await publishDenial('maint', { scopeType: 'organization', scopeTarget: '@acme' }),
    ).toMatchObject(refused);
    expect(await publishDenial('org-maint', { scopeType: 'all', scopeTarget: null })).toMatchObject(
      refused,
    );
    expect(
      await publishDenial('org-maint', { scopeType: 'package', scopeTarget: null }),
    ).toMatchObject(refused);
  });
});

describe('publish grants Promise shims', () => {
  let fixture: RegistryManagementFixture;

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    await Promise.all(
      ['admin-a', 'pkg-owner', 'org-owner', 'maint', 'other'].map((id) =>
        seedRegistryUser(fixture.db, {
          id,
          email: `${id}@example.com`,
          role: id === 'admin-a' ? 'admin' : 'member',
        }),
      ),
    );

    await runSql(
      fixture.db`INSERT INTO "npm_organizations" ${fixture.db.insert({
        id: 'org-acme',
        slug: 'acme',
        scope: '@acme',
        displayName: 'Acme',
        createdAt: 1,
        updatedAt: 1,
      })}`,
    );
    await seedRegistryPackage(fixture.db, { packageName: '@acme/widget', scope: '@acme' });
    await seedRegistryPackage(fixture.db, { packageName: '@acme/other', scope: '@acme' });
    const grants = [
      ['g1', 'pkg-owner', '@acme/widget', null, 'owner'],
      ['g2', 'org-owner', null, 'org-acme', 'owner'],
      ['g3', 'maint', '@acme/widget', null, 'maintainer'],
    ] as const;
    await Promise.all(
      grants.map(([id, userId, packageName, organizationId, role]) =>
        runSql(
          fixture.db`INSERT INTO "npm_publish_grants" ${fixture.db.insert({ id, userId, packageName, organizationId, role })}`,
        ),
      ),
    );
  });

  afterEach(() => {
    fixture.close();
  });

  it('throws the publish access message unless a grant covers the target', async () => {
    const db = fixture.db;
    await expect(
      assertMemberCanPublishTo(db, 'maint', { scopeType: 'package', scopeTarget: '@acme/widget' }),
    ).resolves.toBeUndefined();
    await expect(
      assertMemberCanPublishTo(db, 'org-owner', {
        scopeType: 'package',
        scopeTarget: '@acme/other',
      }),
    ).resolves.toBeUndefined();
    await expect(
      assertMemberCanPublishTo(db, 'org-owner', {
        scopeType: 'organization',
        scopeTarget: '@acme',
      }),
    ).resolves.toBeUndefined();
    await Promise.all(
      (
        [
          { scopeType: 'package', scopeTarget: '@acme/other' },
          { scopeType: 'organization', scopeTarget: '@acme' },
          { scopeType: 'all', scopeTarget: null },
          { scopeType: 'package', scopeTarget: null },
        ] as const
      ).map((target) =>
        expect(assertMemberCanPublishTo(db, 'other', target)).rejects.toThrow(
          PUBLISH_ACCESS_REQUIRED_MESSAGE,
        ),
      ),
    );

    await expect(
      assertMemberCanPublishTo(db, 'maint', { scopeType: 'all', scopeTarget: null }),
    ).rejects.toThrow(PUBLISH_ACCESS_REQUIRED_MESSAGE);
  });

  it('resolves package roles and throws the role message', async () => {
    const db = fixture.db;
    await expect(
      resolvePackageRole(db, { id: 'admin-a', role: 'admin' }, '@acme/widget'),
    ).resolves.toBe('admin');
    await expect(resolvePackageRole(db, { id: 'maint' }, '@acme/widget')).resolves.toBe(
      'maintainer',
    );
    await expect(
      resolvePackageRole(db, { id: 'other', role: 'member' }, '@acme/widget'),
    ).resolves.toBeNull();
    await expect(
      assertPackageRole(db, { id: 'maint' }, '@acme/widget', 'maintainer'),
    ).resolves.toBeUndefined();
    await expect(
      assertPackageRole(db, { id: 'pkg-owner' }, '@acme/widget', 'owner'),
    ).resolves.toBeUndefined();
    await expect(assertPackageRole(db, { id: 'maint' }, '@acme/widget', 'owner')).rejects.toThrow(
      'This action requires an administrator or an owner of this package.',
    );
    await expect(
      assertPackageRole(db, { id: 'other' }, '@acme/widget', 'maintainer'),
    ).rejects.toThrow('This action requires an administrator or a maintainer of this package.');
  });

  it('decides who may manage a target', async () => {
    const db = fixture.db;
    const widget = { packageName: '@acme/widget', organizationScope: null };
    const organization = { packageName: null, organizationScope: '@acme' };

    await expect(canManageNpmTarget(db, { id: 'admin-a', role: 'admin' }, widget)).resolves.toBe(
      true,
    );
    await expect(canManageNpmTarget(db, { id: 'pkg-owner' }, widget)).resolves.toBe(true);
    await expect(canManageNpmTarget(db, { id: 'maint' }, widget)).resolves.toBe(false);
    await expect(canManageNpmTarget(db, { id: 'org-owner' }, widget)).resolves.toBe(true);
    await expect(
      canManageNpmTarget(db, { id: 'org-owner' }, { packageName: 'solo', organizationScope: null }),
    ).resolves.toBe(false);
    await expect(canManageNpmTarget(db, { id: 'org-owner' }, organization)).resolves.toBe(true);
    await expect(canManageNpmTarget(db, { id: 'pkg-owner' }, organization)).resolves.toBe(false);
    await expect(
      canManageNpmTarget(db, { id: 'org-owner' }, { packageName: null, organizationScope: null }),
    ).resolves.toBe(false);
  });

  it('loads grants with the member and organization details their audit events name', async () => {
    const rows = await loadGrantsForAudit(
      fixture.db,
      sql`"npm_publish_grants"."user_id" = ${'org-owner'}`,
    );
    expect(rows).toEqual([
      {
        id: 'g2',
        userId: 'org-owner',
        userEmail: 'org-owner@example.com',
        packageName: null,
        organizationId: 'org-acme',
        organizationScope: '@acme',
        role: 'owner',
      },
    ]);
    expect(
      await loadGrantsForAudit(fixture.db, sql`"npm_publish_grants"."user_id" = ${'nobody'}`),
    ).toEqual([]);
  });

  it('ignores organization grants when the organization is archived', async () => {
    await runSql(
      fixture.db`UPDATE "npm_organizations" SET "status" = ${'archived'} WHERE "npm_organizations"."id" = ${'org-acme'}`,
    );

    const results = await runWithClient(
      fixture.db,
      PublishGrants.use((grants) =>
        Effect.gen(function* () {
          return {
            hasOrgGrant: yield* grants.userHasOrganizationGrant('org-owner', '@acme'),
            hasPkgGrantViaOrg: yield* grants.userHasPackageGrant('org-owner', '@acme/other'),
            orgRole: yield* grants.getOrganizationGrantRole('org-owner', '@acme'),
            pkgRoleViaOrg: yield* grants.getPackageGrantRole('org-owner', '@acme/other'),
            directPkgRoleStillWorks: yield* grants.getPackageGrantRole('pkg-owner', '@acme/widget'),
            canManageOrg: yield* grants.canManageNpmTarget(
              { id: 'org-owner', role: 'member' },
              { packageName: null, organizationScope: '@acme' },
            ),
            canManageScopedPkgViaOrg: yield* grants.canManageNpmTarget(
              { id: 'org-owner', role: 'member' },
              { packageName: '@acme/other', organizationScope: null },
            ),
          };
        }),
      ),
      PublishGrants.layer,
    );
    expect(results).toEqual({
      hasOrgGrant: false,
      hasPkgGrantViaOrg: false,
      orgRole: null,
      pkgRoleViaOrg: null,
      directPkgRoleStillWorks: 'owner',
      canManageOrg: false,
      canManageScopedPkgViaOrg: false,
    });
  });
});

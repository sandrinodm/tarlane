import type { WebServices } from '@/server/runtime/layer.server.ts';
import type { CookieJar } from '@/server/runtime/request.server.ts';
import type { HandlerError } from '@/server/runtime/thrown.server.ts';
import type { TestServicesRuntime } from '@/test/runtime.ts';
import type { RegistryManagementFixture, RegistryManagementTestDb } from '@/test/test-utils.ts';

import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { RecordedHeaders } from '@/server/runtime/request.server.ts';
import { toThrown } from '@/server/runtime/thrown.server.ts';
import { createUnusedD1 } from '@/test/bindings.ts';
import {
  makeTestServicesRuntime,
  runWithLayer,
  runWithLayerUnmapped,
  testLayer,
  testServices,
} from '@/test/runtime.ts';
import {
  createRegistryManagementFixture,
  seedRegistryPackage,
  seedRegistryUser,
  seedRows,
} from '@/test/test-utils.ts';
import * as schema from '@tarlane/db';
import { Database, makeDatabase } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { Effect, Exit, Layer, Schema } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import {
  CreateGrantSchema,
  createPublishGrantHandler,
  DeleteGrantSchema,
  deletePublishGrantHandler,
  getMyPublishGrantsHandler,
  getOrganizationPublishGrantsHandler,
  getPackagePublishGrantsHandler,
  getPublishAccessPermissionsHandler,
  getPublishGrantCandidatesHandler,
  getUserPublishGrantsHandler,
  GrantTargetSchema,
  OrganizationGrantsSchema,
  PackageGrantsSchema,
  UpdateGrantRoleSchema,
  updatePublishGrantRoleHandler,
  UserGrantsSchema,
} from './operations.server.ts';

const parseJsonObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const RolePayload = Schema.Struct({ role: Schema.String });
const parseRolePayload = Schema.decodeUnknownSync(Schema.fromJsonString(RolePayload));

function compareGrantPair(left: readonly [string, string], right: readonly [string, string]) {
  return left[0].localeCompare(right[0]);
}

function spyRacingBatch(
  fixture: RegistryManagementFixture,
  options: { insertCompetitor: boolean },
) {
  return vi.spyOn(fixture.db.config.db, 'batch').mockImplementation(() => {
    if (options.insertCompetitor) {
      fixture.sqliteDb
        .prepare(
          `INSERT INTO npm_publish_grants (id, user_id, package_name, role)
           VALUES ('g-raced', 'member-a', 'solo', 'maintainer')`,
        )
        .run();
    }

    return Promise.reject(new Error('UNIQUE constraint failed: publish_grants.user_id'));
  });
}

function decodeSchema<S extends Schema.Decoder<unknown>>(schemaToRun: S, input: unknown) {
  return Schema.decodeUnknownSync(schemaToRun)(input);
}

/**
 * Inserts a grant straight into the database, bypassing permission checks.
 */
async function seedGrant(
  db: RegistryManagementTestDb,
  id: string,
  userId: string,
  target: { packageName?: string; organizationId?: string },
  role: 'maintainer' | 'owner',
) {
  await runSql(
    db`INSERT INTO "npm_publish_grants" ${db.insert({
      id,
      userId,
      packageName: target.packageName ?? null,
      organizationId: target.organizationId ?? null,
      role,
    })}`,
  );
}

const serverFunctionMocks = {
  user: {
    id: 'operator-a',
    email: 'operator@example.com',
    displayName: null,
    role: 'admin' as 'admin' | 'member',
  },
};

/**
 * Switches the signed-in user for the next operation calls.
 */
function actAs(id: string, role: 'admin' | 'member') {
  serverFunctionMocks.user.id = id;
  serverFunctionMocks.user.email =
    id === 'operator-a' ? 'operator@example.com' : `${id}@example.com`;
  serverFunctionMocks.user.role = role;
}

describe('npm publish grant functions', () => {
  let fixture: RegistryManagementFixture;
  let runtime: TestServicesRuntime;
  /**
   * Runs a handler as the signed-in user on services shared by every call of the test, so generated
   * ids keep counting up across calls.
   */
  const run = async <A>(
    effect: Effect.Effect<A, HandlerError, WebServices | CookieJar | RecordedHeaders>,
    as: typeof serverFunctionMocks.user | null = serverFunctionMocks.user,
  ): Promise<A> => {
    const exit = await runtime.runPromiseExit(
      effect.pipe(Effect.provide(CurrentUser.layerTest(as === null ? null : { ...as }))),
    );
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }

    throw toThrown(exit.cause);
  };
  /**
   * Runs a handler and reports whether it failed and which cache header it set.
   */
  const observe = <A, E extends HandlerError>(
    effect: Effect.Effect<A, E, WebServices | RecordedHeaders>,
  ) =>
    run(
      Effect.gen(function* () {
        const exit = yield* Effect.exit(effect);
        return {
          failed: Exit.isFailure(exit),
          cacheControl: (yield* RecordedHeaders).headers.get('cache-control'),
        };
      }),
    );
  const getPackagePublishGrants = (input: { data: unknown }) =>
    run(getPackagePublishGrantsHandler(input.data));
  const getOrganizationPublishGrants = (input: { data: unknown }) =>
    run(getOrganizationPublishGrantsHandler(input.data));
  const getUserPublishGrants = (input: { data: unknown }) =>
    run(getUserPublishGrantsHandler(input.data));
  const getMyPublishGrants = () => run(getMyPublishGrantsHandler());
  const getPublishAccessPermissions = (input: { data: unknown }) =>
    run(getPublishAccessPermissionsHandler(input.data));
  const getPublishGrantCandidates = (input: { data: unknown }) =>
    run(getPublishGrantCandidatesHandler(input.data));
  const createPublishGrant = (input: { data: unknown }) =>
    run(createPublishGrantHandler(input.data));
  const updatePublishGrantRole = (input: { data: unknown }) =>
    run(updatePublishGrantRoleHandler(input.data));
  const deletePublishGrant = (input: { data: unknown }) =>
    run(deletePublishGrantHandler(input.data));

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    runtime = makeTestServicesRuntime({ db: fixture.db });
    await seedRegistryUser(fixture.db, serverFunctionMocks.user);
    await seedRegistryUser(fixture.db, {
      id: 'member-a',
      email: 'alice@example.com',
      role: 'member',
    });
    await seedRegistryUser(fixture.db, {
      id: 'member-b',
      email: 'bob@example.com',
      role: 'member',
    });
    await Promise.all(
      ['pkg-owner', 'org-owner', 'maint', 'other'].map((id) =>
        seedRegistryUser(fixture.db, { id, email: `${id}@example.com`, role: 'member' }),
      ),
    );

    await runSql(
      fixture.db`INSERT INTO "npm_organizations" ${fixture.db.insert({
        id: 'org-acme',
        slug: 'acme',
        scope: '@acme',
        displayName: 'Acme',
        createdAt: 100,
        updatedAt: 100,
      })}`,
    );
    await seedRegistryPackage(fixture.db, { packageName: '@acme/widget', scope: '@acme' });
    await seedRegistryPackage(fixture.db, { packageName: '@acme/other', scope: '@acme' });
    await seedRegistryPackage(fixture.db, { packageName: 'solo', scope: null });
  });

  afterEach(async () => {
    await runtime.dispose();
    fixture.close();
    actAs('operator-a', 'admin');
  });

  it('creates package and organization grants with audit events naming the member and target', async () => {
    const pkg = await createPublishGrant({ data: { userId: 'member-a', packageName: 'solo' } });
    const org = await createPublishGrant({
      data: { userId: 'member-a', organizationId: 'org-acme' },
    });

    expect(pkg.created).toBe(true);
    expect(org.created).toBe(true);
    expect(
      await runSql(
        Sql.readRows(
          schema.publishGrants,
          fixture.db`SELECT *
FROM "npm_publish_grants"`,
        ),
      ),
    ).toHaveLength(2);
    const events = await runSql(
      Sql.readRows(
        schema.auditLogs,
        fixture.db`SELECT *
FROM "audit_logs"`,
      ),
    );
    expect(events.map((event) => event.eventType).toSorted()).toEqual([
      'npm.publish_grant.create',
      'npm.publish_grant.create',
    ]);
    const packageEvent = events.find((event) => event.targetId === 'solo');
    expect(packageEvent).toMatchObject({
      actorUserId: 'operator-a',
      actorLabel: 'operator@example.com',
      targetType: 'artifact',
      artifactKind: 'npm_package',
    });
    expect(parseJsonObject(packageEvent?.payloadJson ?? '{}')).toMatchObject({
      grantId: pkg.id,
      memberUserId: 'member-a',
      memberEmail: 'alice@example.com',
      packageName: 'solo',
    });
    const orgEvent = events.find((event) => event.targetId === 'org-acme');
    expect(orgEvent).toMatchObject({ targetType: 'organization' });
    expect(parseJsonObject(orgEvent?.payloadJson ?? '{}')).toMatchObject({
      memberEmail: 'alice@example.com',
      organizationId: 'org-acme',
      organizationScope: '@acme',
    });
  });

  it('treats duplicate grants as idempotent without a second audit event', async () => {
    const first = await createPublishGrant({ data: { userId: 'member-a', packageName: 'solo' } });
    const second = await createPublishGrant({ data: { userId: 'member-a', packageName: 'solo' } });
    expect(second).toEqual({ id: first.id, created: false });
    expect(
      await runSql(
        Sql.readRows(
          schema.publishGrants,
          fixture.db`SELECT *
FROM "npm_publish_grants"`,
        ),
      ),
    ).toHaveLength(1);
    expect(
      await runSql(
        Sql.readRows(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"`,
        ),
      ),
    ).toHaveLength(1);
  });

  it('rejects unknown users, packages, organizations, and ambiguous targets', async () => {
    await expect(
      createPublishGrant({ data: { userId: 'ghost', packageName: 'solo' } }),
    ).rejects.toThrow('User was not found.');
    await expect(
      createPublishGrant({ data: { userId: 'member-a', packageName: 'missing' } }),
    ).rejects.toThrow('Package was not found.');
    await expect(
      createPublishGrant({ data: { userId: 'member-a', organizationId: 'missing' } }),
    ).rejects.toThrow('Organization was not found.');
    await expect(createPublishGrant({ data: { userId: 'member-a' } })).rejects.toThrow(
      'Choose either',
    );
    await expect(
      createPublishGrant({
        data: { userId: 'member-a', packageName: 'solo', organizationId: 'org-acme' },
      }),
    ).rejects.toThrow('Choose either');
    expect(
      await runSql(
        Sql.readRows(
          schema.publishGrants,
          fixture.db`SELECT *
FROM "npm_publish_grants"`,
        ),
      ),
    ).toHaveLength(0);
  });

  it('deletes grants with an audit event and ignores missing grants', async () => {
    const grant = await createPublishGrant({ data: { userId: 'member-a', packageName: 'solo' } });
    expect(await deletePublishGrant({ data: { grantId: grant.id } })).toEqual({
      ok: true,
      deleted: true,
    });
    expect(await deletePublishGrant({ data: { grantId: grant.id } })).toEqual({
      ok: true,
      deleted: false,
    });
    expect(
      await runSql(
        Sql.readRows(
          schema.publishGrants,
          fixture.db`SELECT *
FROM "npm_publish_grants"`,
        ),
      ),
    ).toHaveLength(0);
    const event = await runSql(
      Sql.readFirst(
        schema.auditLogs,
        fixture.db`SELECT *
FROM "audit_logs"
WHERE "audit_logs"."event_type" = ${'npm.publish_grant.delete'}`,
      ),
    );
    expect(parseJsonObject(event?.payloadJson ?? '{}')).toMatchObject({
      grantId: grant.id,
      memberEmail: 'alice@example.com',
      packageName: 'solo',
    });
  });

  it('lists direct and organization-derived grants for a package', async () => {
    await createPublishGrant({ data: { userId: 'member-a', packageName: '@acme/widget' } });
    await createPublishGrant({ data: { userId: 'member-b', organizationId: 'org-acme' } });
    await createPublishGrant({ data: { userId: 'member-b', packageName: '@acme/other' } });

    const widget = await getPackagePublishGrants({ data: { packageName: '@acme/widget' } });
    expect(
      widget.map((grant) => [grant.userEmail, grant.packageName, grant.organizationScope]),
    ).toEqual([
      ['alice@example.com', '@acme/widget', null],
      ['bob@example.com', null, '@acme'],
    ]);
    expect(await getPackagePublishGrants({ data: { packageName: 'solo' } })).toEqual([]);
  });

  it('lists grants for an organization and for a user', async () => {
    await createPublishGrant({ data: { userId: 'member-a', organizationId: 'org-acme' } });
    await createPublishGrant({ data: { userId: 'member-a', packageName: 'solo' } });
    await createPublishGrant({ data: { userId: 'member-b', organizationId: 'org-acme' } });

    const organization = await getOrganizationPublishGrants({
      data: { organizationId: 'org-acme' },
    });
    expect(organization.map((grant) => grant.userEmail)).toEqual([
      'alice@example.com',
      'bob@example.com',
    ]);
    const user = await getUserPublishGrants({ data: { userId: 'member-a' } });
    expect(
      user
        .map((grant) => grant.packageName ?? grant.organizationScope ?? '')
        .toSorted((left, right) => left.localeCompare(right)),
    ).toEqual(['@acme', 'solo']);
  });

  it('lets members list their own grants but not other users', async () => {
    await createPublishGrant({ data: { userId: 'member-a', organizationId: 'org-acme' } });
    await createPublishGrant({ data: { userId: 'member-a', packageName: 'solo', role: 'owner' } });
    actAs('member-a', 'member');

    expect(await getUserPublishGrants({ data: { userId: 'member-a' } })).toHaveLength(2);
    await expect(getUserPublishGrants({ data: { userId: 'member-b' } })).rejects.toThrow(
      'This action requires an administrator',
    );
    expect(await getMyPublishGrants()).toEqual({
      packages: ['solo'],
      organizations: [{ id: 'org-acme', scope: '@acme', displayName: 'Acme' }],
      coveredPackages: ['@acme/other', '@acme/widget', 'solo'],
    });
  });

  it.each([49, 50, 51, 120])(
    'lists the covered packages of a member granted %i organizations',
    async (count) => {
      const ids = Array.from({ length: count }, (_, index) => `org-${index}`);
      await seedRows(
        fixture.db,
        'npm_organizations',
        ids.map((id, index) => ({
          id,
          slug: `team${index}`,
          scope: `@team${index}`,
          displayName: `Team ${index}`,
          createdAt: 100,
          updatedAt: 100,
        })),
      );
      await seedRows(
        fixture.db,
        'npm_packages',
        ids.map((id, index) => ({
          name: `@team${index}/lib`,
          normalizedName: `@team${index}/lib`,
          scope: `@team${index}`,
          organizationId: id,
          visibility: 'private' as const,
          updatedAt: 100,
        })),
      );
      await seedRows(
        fixture.db,
        'npm_publish_grants',
        ids.map((organizationId, index) => ({
          id: `g-many-${index}`,
          userId: 'member-a',
          organizationId,
          role: 'maintainer' as const,
        })),
      );
      actAs('member-a', 'member');

      const mine = await getMyPublishGrants();
      expect(mine.organizations).toHaveLength(count);
      expect(mine.coveredPackages).toHaveLength(count);
    },
  );

  describe('roles and permissions', () => {
    beforeEach(async () => {
      await seedGrant(
        fixture.db,
        'g-pkg-owner',
        'pkg-owner',
        { packageName: '@acme/widget' },
        'owner',
      );
      await seedGrant(
        fixture.db,
        'g-org-owner',
        'org-owner',
        { organizationId: 'org-acme' },
        'owner',
      );
      await seedGrant(
        fixture.db,
        'g-maint',
        'maint',
        { packageName: '@acme/widget' },
        'maintainer',
      );
      await seedGrant(
        fixture.db,
        'g-org-maint',
        'member-b',
        { organizationId: 'org-acme' },
        'maintainer',
      );
    });

    it('defaults to maintainer and records the role in the audit payload', async () => {
      const created = await createPublishGrant({
        data: { userId: 'member-a', packageName: 'solo' },
      });
      const owner = await createPublishGrant({
        data: { userId: 'member-b', packageName: 'solo', role: 'owner' },
      });

      const rows = await runSql(
        Sql.readRows(
          schema.publishGrants,
          fixture.db`SELECT *
FROM "npm_publish_grants"
WHERE "npm_publish_grants"."package_name" = ${'solo'}`,
        ),
      );
      expect(rows.map((row) => [row.id, row.role] as const).toSorted(compareGrantPair)).toEqual(
        (
          [
            [created.id, 'maintainer'],
            [owner.id, 'owner'],
          ] as const
        ).toSorted(compareGrantPair),
      );
      const events = await runSql(
        Sql.readRows(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"`,
        ),
      );
      expect(
        events
          .map((event) => parseRolePayload(event.payloadJson).role)
          .toSorted((left, right) => left.localeCompare(right)),
      ).toEqual(['maintainer', 'owner']);
      await expect(
        createPublishGrant({
          data: { userId: 'member-a', packageName: 'solo', role: 'root' },
        }),
      ).rejects.toThrow('Expected');
    });

    it('lets administrators manage everything but rejects administrators as recipients', async () => {
      await expect(
        createPublishGrant({ data: { userId: 'operator-a', packageName: 'solo' } }),
      ).rejects.toThrow('Access can only be granted to members');
      await expect(
        createPublishGrant({ data: { userId: 'member-a', organizationId: 'org-acme' } }),
      ).resolves.toMatchObject({
        created: true,
      });
      await expect(
        updatePublishGrantRole({ data: { grantId: 'g-org-maint', role: 'owner' } }),
      ).resolves.toEqual({
        ok: true,
        updated: true,
      });
      await expect(deletePublishGrant({ data: { grantId: 'g-maint' } })).resolves.toEqual({
        ok: true,
        deleted: true,
      });
    });

    it('lets a package owner manage direct grants on that package only', async () => {
      actAs('pkg-owner', 'member');

      const created = await createPublishGrant({
        data: { userId: 'member-a', packageName: '@acme/widget', role: 'owner' },
      });
      expect(created.created).toBe(true);
      await expect(
        updatePublishGrantRole({ data: { grantId: 'g-maint', role: 'owner' } }),
      ).resolves.toMatchObject({
        updated: true,
      });
      await expect(deletePublishGrant({ data: { grantId: 'g-maint' } })).resolves.toMatchObject({
        deleted: true,
      });
      const events = await runSql(
        Sql.readRows(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"`,
        ),
      );
      expect(events.map((event) => event.eventType).toSorted()).toEqual([
        'npm.publish_grant.create',
        'npm.publish_grant.delete',
        'npm.publish_grant.update',
      ]);
      expect(events.every((event) => event.actorUserId === 'pkg-owner')).toBe(true);

      await expect(
        createPublishGrant({ data: { userId: 'member-a', packageName: '@acme/other' } }),
      ).rejects.toThrow('owners of this package');
      await expect(
        createPublishGrant({ data: { userId: 'member-a', organizationId: 'org-acme' } }),
      ).rejects.toThrow('owners of this organization');
      await expect(
        updatePublishGrantRole({ data: { grantId: 'g-org-maint', role: 'owner' } }),
      ).rejects.toThrow('owners of this organization');
      await expect(deletePublishGrant({ data: { grantId: 'g-org-owner' } })).rejects.toThrow(
        'owners of this organization',
      );
    });

    it('lets an organization owner manage organization grants and direct grants on its packages', async () => {
      actAs('org-owner', 'member');

      await expect(
        createPublishGrant({ data: { userId: 'member-a', organizationId: 'org-acme' } }),
      ).resolves.toMatchObject({
        created: true,
      });
      await expect(
        createPublishGrant({
          data: { userId: 'member-a', packageName: '@acme/other', role: 'owner' },
        }),
      ).resolves.toMatchObject({ created: true });
      await expect(
        updatePublishGrantRole({ data: { grantId: 'g-maint', role: 'owner' } }),
      ).resolves.toMatchObject({
        updated: true,
      });
      await expect(deletePublishGrant({ data: { grantId: 'g-org-maint' } })).resolves.toMatchObject(
        { deleted: true },
      );
      await expect(
        createPublishGrant({ data: { userId: 'member-a', packageName: 'solo' } }),
      ).rejects.toThrow('owners of this package');
    });

    it.each(['maint', 'other'])('denies %s any grant management', async (userId) => {
      actAs(userId, 'member');

      await expect(
        createPublishGrant({ data: { userId: 'member-a', packageName: '@acme/widget' } }),
      ).rejects.toThrow('Only administrators and owners');
      await expect(
        updatePublishGrantRole({ data: { grantId: 'g-maint', role: 'owner' } }),
      ).rejects.toThrow('Only administrators and owners');
      await expect(deletePublishGrant({ data: { grantId: 'g-maint' } })).rejects.toThrow(
        'Only administrators and owners',
      );
      expect(
        await runSql(
          Sql.readRows(
            schema.publishGrants,
            fixture.db`SELECT *
FROM "npm_publish_grants"`,
          ),
        ),
      ).toHaveLength(4);
    });

    it('refuses non-administrators granting or raising access for themselves', async () => {
      actAs('org-owner', 'member');
      const message = "You can't grant access to yourself; ask another owner or an administrator.";
      await expect(
        createPublishGrant({
          data: { userId: 'org-owner', packageName: '@acme/widget', role: 'owner' },
        }),
      ).rejects.toThrow(message);
      await expect(
        createPublishGrant({ data: { userId: 'org-owner', organizationId: 'org-acme' } }),
      ).rejects.toThrow(message);
      expect(
        await runSql(
          Sql.readRows(
            schema.publishGrants,
            fixture.db`SELECT *
FROM "npm_publish_grants"`,
          ),
        ),
      ).toHaveLength(4);

      await seedGrant(
        fixture.db,
        'g-self-pkg',
        'org-owner',
        { packageName: '@acme/other' },
        'maintainer',
      );
      await expect(
        updatePublishGrantRole({ data: { grantId: 'g-self-pkg', role: 'owner' } }),
      ).rejects.toThrow(message);
      expect(
        (
          await runSql(
            Sql.readRows(
              schema.publishGrants,
              fixture.db`SELECT *
FROM "npm_publish_grants"`,
            ),
          )
        ).find((row) => row.id === 'g-self-pkg'),
      ).toMatchObject({
        role: 'maintainer',
      });
      actAs('operator-a', 'admin');
      await expect(
        createPublishGrant({ data: { userId: 'member-a', organizationId: 'org-acme' } }),
      ).resolves.toMatchObject({
        created: true,
      });
    });

    it('lets owners demote their own grant', async () => {
      actAs('org-owner', 'member');

      await expect(
        updatePublishGrantRole({ data: { grantId: 'g-org-owner', role: 'maintainer' } }),
      ).resolves.toEqual({
        ok: true,
        updated: true,
      });
    });

    it('lets owners remove their own grant', async () => {
      actAs('org-owner', 'member');

      await expect(deletePublishGrant({ data: { grantId: 'g-org-owner' } })).resolves.toMatchObject(
        { deleted: true },
      );
    });

    it('reports a conflict when the member already holds a different role', async () => {
      await expect(
        createPublishGrant({
          data: { userId: 'maint', packageName: '@acme/widget', role: 'owner' },
        }),
      ).rejects.toThrow(
        'maint@example.com already has maintainer access; change the role instead.',
      );
      await expect(
        createPublishGrant({
          data: { userId: 'maint', packageName: '@acme/widget', role: 'maintainer' },
        }),
      ).resolves.toEqual({ id: 'g-maint', created: false });
    });

    it('refuses new grants on archived organizations but still allows removals', async () => {
      await runSql(fixture.db`UPDATE "npm_organizations" SET "status" = ${'archived'}
WHERE "npm_organizations"."id" = ${'org-acme'}`);

      await expect(
        createPublishGrant({ data: { userId: 'member-a', organizationId: 'org-acme' } }),
      ).rejects.toThrow("Archived organizations can't receive new access grants.");
      await expect(
        updatePublishGrantRole({ data: { grantId: 'g-org-maint', role: 'owner' } }),
      ).rejects.toThrow("Archived organizations can't receive new access grants.");
      await expect(deletePublishGrant({ data: { grantId: 'g-org-maint' } })).resolves.toMatchObject(
        { deleted: true },
      );
    });

    it('writes no phantom audit event when a publish grant is deleted concurrently before update or delete', async () => {
      const base = makeDatabase(fixture.db, createUnusedD1());
      let deleteBeforeBatch = true;
      const racingDb = Layer.succeed(
        Database,
        Database.of({
          ...base,
          query: (operation, runQuery) =>
            deleteBeforeBatch &&
            (operation === 'publishGrants.updateBatch' || operation === 'publishGrants.deleteBatch')
              ? Effect.promise(() => {
                  deleteBeforeBatch = false;
                  return runSql(
                    fixture.db`DELETE FROM "npm_publish_grants" WHERE "npm_publish_grants"."id" = ${'g-maint'}`,
                  );
                }).pipe(Effect.andThen(base.query(operation, runQuery)))
              : base.query(operation, runQuery),
        }),
      );
      await expect(
        runWithLayer(
          updatePublishGrantRoleHandler({ grantId: 'g-maint', role: 'owner' }),
          Layer.merge(testLayer({ db: fixture.db, user: serverFunctionMocks.user }), racingDb),
        ),
      ).rejects.toThrow('Grant was not found.');

      deleteBeforeBatch = true;
      await runSql(
        fixture.db`INSERT INTO "npm_publish_grants" ${fixture.db.insert({
          id: 'g-maint',
          userId: 'maint',
          packageName: '@acme/widget',
          role: 'maintainer',
        })}`,
      );
      await expect(
        runWithLayer(
          deletePublishGrantHandler({ grantId: 'g-maint' }),
          Layer.merge(testLayer({ db: fixture.db, user: serverFunctionMocks.user }), racingDb),
        ),
      ).resolves.toEqual({ ok: true, deleted: false });

      const events = await runSql(
        Sql.readRows(schema.auditLogs, fixture.db`SELECT * FROM "audit_logs"`),
      );
      expect(events).toEqual([]);
    });

    it('aborts publish grant creation when the actor loses owner authority before the batch commits', async () => {
      actAs('pkg-owner', 'member');
      const base = makeDatabase(fixture.db, createUnusedD1());
      const racingDb = Layer.succeed(
        Database,
        Database.of({
          ...base,
          query: (operation, runQuery) =>
            operation === 'publishGrants.createBatch'
              ? Effect.promise(() =>
                  runSql(
                    fixture.db`DELETE FROM "npm_publish_grants" WHERE "npm_publish_grants"."id" = ${'g-pkg-owner'}`,
                  ),
                ).pipe(Effect.andThen(base.query(operation, runQuery)))
              : base.query(operation, runQuery),
        }),
      );
      await expect(
        runWithLayer(
          createPublishGrantHandler({
            userId: 'member-a',
            packageName: '@acme/widget',
            role: 'owner',
          }),
          Layer.merge(testLayer({ db: fixture.db, user: serverFunctionMocks.user }), racingDb),
        ),
      ).rejects.toThrow('Only administrators and owners of this package can manage its access.');

      const inserted = await runSql(
        Sql.readRows(
          schema.publishGrants,
          fixture.db`SELECT * FROM "npm_publish_grants" WHERE "npm_publish_grants"."user_id" = ${'member-a'}`,
        ),
      );
      expect(inserted).toEqual([]);
    });

    it('records role changes and ignores unchanged roles', async () => {
      await updatePublishGrantRole({ data: { grantId: 'g-maint', role: 'owner' } });
      await expect(
        updatePublishGrantRole({ data: { grantId: 'g-maint', role: 'owner' } }),
      ).resolves.toEqual({
        ok: true,
        updated: false,
      });
      await expect(
        updatePublishGrantRole({ data: { grantId: 'missing', role: 'owner' } }),
      ).rejects.toThrow('Grant was not found.');

      const events = await runSql(
        Sql.readRows(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"`,
        ),
      );
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        eventType: 'npm.publish_grant.update',
        targetId: '@acme/widget',
      });
      expect(parseJsonObject(events[0]?.payloadJson ?? '{}')).toMatchObject({
        grantId: 'g-maint',
        memberEmail: 'maint@example.com',
        role: 'owner',
        previousRole: 'maintainer',
      });
    });

    it('includes the role in delete audit payloads', async () => {
      await deletePublishGrant({ data: { grantId: 'g-pkg-owner' } });

      const event = await runSql(
        Sql.readFirst(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"`,
        ),
      );
      expect(event?.eventType).toBe('npm.publish_grant.delete');
      expect(parseJsonObject(event?.payloadJson ?? '{}')).toMatchObject({
        grantId: 'g-pkg-owner',
        role: 'owner',
      });
    });

    it('reports management rights and lists candidates only for managers', async () => {
      actAs('pkg-owner', 'member');
      expect(await getPublishAccessPermissions({ data: { packageName: '@acme/widget' } })).toEqual({
        canManageGrants: true,
        canManageOrganizationGrants: false,
      });
      const candidates = await getPublishGrantCandidates({ data: { packageName: '@acme/widget' } });
      expect(candidates.map((candidate) => candidate.id)).toEqual([
        'member-a',
        'member-b',
        'org-owner',
        'other',
      ]);

      actAs('org-owner', 'member');
      expect(await getPublishAccessPermissions({ data: { packageName: '@acme/widget' } })).toEqual({
        canManageGrants: true,
        canManageOrganizationGrants: true,
      });
      expect(await getPublishAccessPermissions({ data: { organizationId: 'org-acme' } })).toEqual({
        canManageGrants: true,
        canManageOrganizationGrants: true,
      });

      actAs('maint', 'member');
      expect(await getPublishAccessPermissions({ data: { packageName: '@acme/widget' } })).toEqual({
        canManageGrants: false,
        canManageOrganizationGrants: false,
      });
      await expect(
        getPublishGrantCandidates({ data: { packageName: '@acme/widget' } }),
      ).rejects.toThrow('Only administrators and owners');
    });
  });

  describe('request checks', () => {
    it('sets the private no-store header on every read', async () => {
      const results = await Promise.all([
        observe(getPackagePublishGrantsHandler({ packageName: 'solo' })),
        observe(getOrganizationPublishGrantsHandler({ organizationId: 'org-acme' })),
        observe(getUserPublishGrantsHandler({ userId: 'member-a' })),
        observe(getMyPublishGrantsHandler()),
        observe(getPublishAccessPermissionsHandler({ packageName: 'solo' })),
        observe(getPublishGrantCandidatesHandler({ packageName: 'solo' })),
      ]);
      expect(results).toEqual(
        Array.from({ length: 6 }, () => ({ failed: false, cacheControl: 'private, no-store' })),
      );
    });

    it('sends anonymous requests to the login page before any query runs', async () => {
      const before = fixture.sqlStatements.length;
      const calls = [
        () => run(getPackagePublishGrantsHandler({ packageName: 'solo' }), null),
        () => run(getOrganizationPublishGrantsHandler({ organizationId: 'org-acme' }), null),
        () => run(getUserPublishGrantsHandler({ userId: 'member-a' }), null),
        () => run(getMyPublishGrantsHandler(), null),
        () => run(getPublishAccessPermissionsHandler({ packageName: 'solo' }), null),
        () => run(getPublishGrantCandidatesHandler({ packageName: 'solo' }), null),
        () => run(createPublishGrantHandler({ userId: 'member-a', packageName: 'solo' }), null),
        () => run(updatePublishGrantRoleHandler({ grantId: 'g', role: 'owner' }), null),
        () => run(deletePublishGrantHandler({ grantId: 'g' }), null),
      ];
      await Promise.all(
        calls.map((call) => expect(call()).rejects.toMatchObject({ options: { to: '/login' } })),
      );

      expect(fixture.sqlStatements.slice(before)).toEqual([]);
    });

    it('validates input before checking who is asking', async () => {
      await expect(
        run(getPackagePublishGrantsHandler({ packageName: '  ' }), null),
      ).rejects.toThrow('packageName');
      await expect(run(createPublishGrantHandler({ userId: 'member-a' }), null)).rejects.toThrow(
        'Choose either',
      );
      await expect(run(deletePublishGrantHandler(undefined), null)).rejects.toThrow('Expected');
    });

    it('denies other users listing before the header is set or any query runs', async () => {
      actAs('member-a', 'member');
      const before = fixture.sqlStatements.length;

      await expect(observe(getUserPublishGrantsHandler({ userId: 'member-b' }))).resolves.toEqual({
        failed: true,
        cacheControl: null,
      });
      expect(fixture.sqlStatements.slice(before)).toEqual([]);
    });

    it('checks grant management before the candidate lists are read or the header is set', async () => {
      actAs('other', 'member');

      await expect(
        observe(getPublishGrantCandidatesHandler({ packageName: '@acme/widget' })),
      ).resolves.toEqual({
        failed: true,
        cacheControl: null,
      });
      expect(fixture.sqlStatements.some((statement) => statement.includes('from "users"'))).toBe(
        false,
      );
    });

    it('checks permission before looking up the member or the target package', async () => {
      actAs('other', 'member');

      await expect(
        createPublishGrant({ data: { userId: 'ghost', packageName: '@acme/widget' } }),
      ).rejects.toThrow('Only administrators and owners of this package can manage its access.');
      await expect(
        createPublishGrant({ data: { userId: 'ghost', organizationId: 'org-acme' } }),
      ).rejects.toThrow(
        'Only administrators and owners of this organization can manage its access.',
      );
      expect(fixture.sqlStatements.some((statement) => statement.includes('from "packages"'))).toBe(
        false,
      );
    });

    it('reports a missing grant before checking permission, and ignores missing grants on delete', async () => {
      actAs('other', 'member');

      await expect(
        updatePublishGrantRole({ data: { grantId: 'missing', role: 'owner' } }),
      ).rejects.toThrow('Grant was not found.');
      await expect(deletePublishGrant({ data: { grantId: 'missing' } })).resolves.toEqual({
        ok: true,
        deleted: false,
      });
    });

    it('does not offer the viewer or granted members as candidates', async () => {
      await createPublishGrant({ data: { userId: 'member-a', packageName: 'solo' } });
      const asAdmin = await getPublishGrantCandidates({ data: { packageName: 'solo' } });
      expect(asAdmin.map((candidate) => candidate.id)).toEqual([
        'member-b',
        'maint',
        'org-owner',
        'other',
        'pkg-owner',
      ]);
      await seedRegistryUser(fixture.db, {
        id: 'solo-owner',
        email: 'zed@example.com',
        role: 'member',
      });
      await runSql(
        fixture.db`INSERT INTO "npm_publish_grants" ${fixture.db.insert({ id: 'g-solo-owner', userId: 'solo-owner', packageName: 'solo', role: 'owner' })}`,
      );
      actAs('solo-owner', 'member');
      const asOwner = await getPublishGrantCandidates({ data: { packageName: 'solo' } });
      expect(asOwner.map((candidate) => candidate.id)).not.toContain('solo-owner');
      expect(asOwner.map((candidate) => candidate.id)).not.toContain('member-a');
    });
  });

  /**
   * Runs a create against a racing database.
   */
  async function createOnRacingDb(
    options: { insertCompetitor: boolean },
    role: 'maintainer' | 'owner',
  ) {
    const spy = spyRacingBatch(fixture, options);
    try {
      return await run(
        createPublishGrantHandler({ userId: 'member-a', packageName: 'solo', role }),
      );
    } finally {
      spy.mockRestore();
    }
  }

  describe('concurrent grants', () => {
    it('returns the competing grant when its role matches', async () => {
      await expect(createOnRacingDb({ insertCompetitor: true }, 'maintainer')).resolves.toEqual({
        id: 'g-raced',
        created: false,
      });
    });

    it('reports a conflict when the competing grant has another role', async () => {
      await expect(createOnRacingDb({ insertCompetitor: true }, 'owner')).rejects.toThrow(
        'alice@example.com already has maintainer access; change the role instead.',
      );
    });

    it('rethrows the driver error when no competing grant exists', async () => {
      // The driver text never reaches the browser: it gets a generic message with a reference id.
      await expect(createOnRacingDb({ insertCompetitor: false }, 'maintainer')).rejects.toThrow(
        /^Something went wrong\. Reference: /u,
      );
      // Beneath the generic text, the failure is still the original driver error.
      const spy = spyRacingBatch(fixture, { insertCompetitor: false });
      try {
        await expect(
          runWithLayerUnmapped(
            createPublishGrantHandler({
              userId: 'member-a',
              packageName: 'solo',
              role: 'maintainer',
            }).pipe(Effect.provide(CurrentUser.layerTest({ ...serverFunctionMocks.user }))),
            testServices({ db: fixture.db }),
          ),
        ).rejects.toThrow('UNIQUE constraint failed: publish_grants.user_id');
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('input schemas', () => {
    it('trims ids and names and strips unknown keys', () => {
      expect(
        decodeSchema(PackageGrantsSchema, { packageName: ' @acme/widget ', extra: 1 }),
      ).toEqual({
        packageName: '@acme/widget',
      });
      expect(decodeSchema(OrganizationGrantsSchema, { organizationId: ' org ' })).toEqual({
        organizationId: 'org',
      });
      expect(decodeSchema(UserGrantsSchema, { userId: ' u ' })).toEqual({ userId: 'u' });
      expect(decodeSchema(DeleteGrantSchema, { grantId: ' g ' })).toEqual({ grantId: 'g' });
      for (const empty of ['', '   ']) {
        expect(() => decodeSchema(PackageGrantsSchema, { packageName: empty })).toThrow('Expected');
        expect(() => decodeSchema(UserGrantsSchema, { userId: empty })).toThrow('Expected');
      }

      expect(() => decodeSchema(UserGrantsSchema, { userId: 5 })).toThrow('Expected');
      expect(() => decodeSchema(UserGrantsSchema, undefined)).toThrow('Expected');
    });

    it('requires exactly one of a package and an organization', () => {
      expect(decodeSchema(GrantTargetSchema, { packageName: 'a' })).toEqual({ packageName: 'a' });
      expect(decodeSchema(GrantTargetSchema, { organizationId: ' o ', packageName: null })).toEqual(
        {
          organizationId: 'o',
          packageName: null,
        },
      );
      expect(
        decodeSchema(GrantTargetSchema, { organizationId: 'o', packageName: undefined }),
      ).toEqual({
        organizationId: 'o',
        packageName: undefined,
      });
      for (const input of [
        {},
        { packageName: null, organizationId: null },
        { packageName: 'a', organizationId: 'o' },
      ]) {
        expect(() => decodeSchema(GrantTargetSchema, input)).toThrow(
          'Choose either a package or an organization.',
        );
      }

      expect(() =>
        decodeSchema(GrantTargetSchema, { packageName: '  ', organizationId: 'o' }),
      ).toThrow('Expected');
      expect(() =>
        decodeSchema(GrantTargetSchema, { packageName: 1, organizationId: null }),
      ).toThrow('Expected');
    });

    it('defaults the role to maintainer and only accepts known roles', () => {
      expect(decodeSchema(CreateGrantSchema, { userId: 'u', packageName: 'p' })).toEqual({
        userId: 'u',
        packageName: 'p',
        role: 'maintainer',
      });
      expect(
        decodeSchema(CreateGrantSchema, { userId: 'u', packageName: 'p', role: undefined }).role,
      ).toBe('maintainer');
      expect(
        decodeSchema(CreateGrantSchema, { userId: 'u', organizationId: 'o', role: 'owner' }).role,
      ).toBe('owner');
      expect(() =>
        decodeSchema(CreateGrantSchema, { userId: 'u', packageName: 'p', role: 'root' }),
      ).toThrow('Expected');
      expect(() =>
        decodeSchema(CreateGrantSchema, { userId: 'u', packageName: 'p', role: null }),
      ).toThrow('Expected');
      expect(() => decodeSchema(CreateGrantSchema, { userId: 'u' })).toThrow('Choose either');
      expect(() => decodeSchema(UpdateGrantRoleSchema, { grantId: 'g' })).toThrow('Missing key');
      expect(decodeSchema(UpdateGrantRoleSchema, { grantId: ' g ', role: 'owner' })).toEqual({
        grantId: 'g',
        role: 'owner',
      });
    });
  });
});

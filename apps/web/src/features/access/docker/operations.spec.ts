import type { WebServices } from '@/server/runtime/layer.server.ts';
import type { CookieJar, RecordedHeaders } from '@/server/runtime/request.server.ts';
import type { HandlerError } from '@/server/runtime/thrown.server.ts';
import type { DockerGrantDeletionAuditOptions } from '@/server/services/docker-repository-grants.service.ts';
import type { RegistryManagementFixture } from '@/test/test-utils.ts';
import type { DatabaseClient } from '@tarlane/db/d1';

import { INPUT_LIMITS } from '@/input-limits.ts';
import { DockerGrants } from '@/server/services/docker-repository-grants.service.ts';
import { createUnusedD1 } from '@/test/bindings.ts';
import { runWithClient, runWithLayer, testLayer } from '@/test/runtime.ts';
import { createRegistryManagementFixture } from '@/test/test-utils.ts';
import { Ids } from '@tarlane/crypto';
import * as schema from '@tarlane/db';
import { Database, makeDatabase } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { Effect, Layer, Schema } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import {
  createDockerRepositoryGrantHandler,
  deleteDockerRepositoryGrantHandler,
  getDockerGrantCandidatesHandler,
  getMyDockerAccessHandler,
  getNamespaceDockerGrantsHandler,
  getRepositoryDockerGrantsHandler,
  getUserDockerGrantsHandler,
  updateDockerRepositoryGrantRoleHandler,
} from './operations.server.ts';

const parseJsonObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

/**
 * Mutable test doubles shared with the call helpers.
 */
const serverFunctionMocks = {
  user: {
    id: 'admin-a',
    email: 'admin@example.com',
    displayName: null,
    role: 'admin' as 'admin' | 'member',
  },
};

/**
 * Signs in as a seeded user for the next calls.
 */
function actAs(id: string, email: string, role: 'admin' | 'member') {
  serverFunctionMocks.user = { id, email, displayName: null, role };
}

/**
 * Writes one deletion audit row for every Docker grant a user holds, over an Effect SQL client.
 */
function auditDockerGrantsForUserDeletion(
  db: DatabaseClient,
  userId: string,
  options: DockerGrantDeletionAuditOptions = {},
) {
  return runWithClient(
    db,
    DockerGrants.use((grants) => grants.auditForUserDeletion(userId, options)),
    DockerGrants.layer,
  );
}

describe('docker repository grant functions', () => {
  let fixture: RegistryManagementFixture;

  /**
   * Runs a handler as the current test user against the fixture database, with Docker delete
   * enabled.
   *
   * Ids are random: the deterministic test ids restart for every run, so two writes in one spec
   * would collide.
   */
  const run = <A>(
    effect: Effect.Effect<A, HandlerError, WebServices | CookieJar | RecordedHeaders>,
  ) =>
    runWithLayer(
      effect,
      Layer.merge(
        testLayer({
          db: fixture.db,
          user: serverFunctionMocks.user,
          env: { DOCKER_ENABLE_DELETE: 'true' },
        }),
        Ids.layer,
      ),
    );
  const getRepositoryDockerGrants = (input: { data: unknown }) =>
    run(getRepositoryDockerGrantsHandler(input.data));
  const getNamespaceDockerGrants = (input: { data: unknown }) =>
    run(getNamespaceDockerGrantsHandler(input.data));
  const getUserDockerGrants = (input: { data: unknown }) =>
    run(getUserDockerGrantsHandler(input.data));
  const getMyDockerAccess = () => run(getMyDockerAccessHandler());
  const getDockerGrantCandidates = (input: { data: unknown }) =>
    run(getDockerGrantCandidatesHandler(input.data));
  const createDockerRepositoryGrant = (input: { data: unknown }) =>
    run(createDockerRepositoryGrantHandler(input.data));
  const updateDockerRepositoryGrantRole = (input: { data: unknown }) =>
    run(updateDockerRepositoryGrantRoleHandler(input.data));
  const deleteDockerRepositoryGrant = (input: { data: unknown }) =>
    run(deleteDockerRepositoryGrantHandler(input.data));

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    await runSql(
      fixture.db`INSERT INTO "users" ${fixture.db.insert(
        Sql.nonEmpty(
          (
            [
              ['admin-a', 'admin'],
              ['repo-owner', 'member'],
              ['ns-owner', 'member'],
              ['maintainer', 'member'],
              ['stranger', 'member'],
              ['target', 'member'],
            ] as const
          ).map(([id, role]) => ({
            id,
            email: `${id}@example.com`,
            role,
            createdAt: 100,
            updatedAt: 100,
          })),
        ),
      )}`,
    );
    await runSql(
      fixture.db`INSERT INTO "docker_repositories" ${fixture.db.insert(
        Sql.nonEmpty(
          (
            [
              ['team/api', 'team'],
              ['team/web', 'team'],
              ['other/svc', 'other'],
              ['solo', null],
            ] as const
          ).map(([name, namespace]) => ({
            name,
            normalizedName: name,
            namespace,
            visibility: 'private' as const,
            createdAt: 100,
            updatedAt: 100,
          })),
        ),
      )}`,
    );

    await runSql(
      fixture.db.batch(
        [
          {
            id: 'dgr_repo_owner',
            userId: 'repo-owner',
            repositoryName: 'team/api',
            role: 'owner',
            createdAt: 100,
          },
          {
            id: 'dgr_ns_owner',
            userId: 'ns-owner',
            namespace: 'team',
            role: 'owner',
            createdAt: 100,
          },
          {
            id: 'dgr_maintainer',
            userId: 'maintainer',
            repositoryName: 'team/api',
            role: 'maintainer',
            createdAt: 100,
          },
        ].map(
          (record) =>
            fixture.db`INSERT INTO "docker_repository_grants" ${fixture.db.insert(record)}`,
        ),
      ),
    );
    actAs('admin-a', 'admin@example.com', 'admin');
  });

  afterEach(() => {
    fixture.close();
  });

  /**
   * Counts stored grants.
   */
  async function grantCount() {
    return (
      await runSql(
        Sql.readRows(
          schema.dockerRepositoryGrants,
          fixture.db`SELECT *
FROM "docker_repository_grants"`,
        ),
      )
    ).length;
  }

  describe('create permissions', () => {
    it.each([
      ['admin-a', 'admin', 'team/api'],
      ['repo-owner', 'member', 'team/api'],
      ['ns-owner', 'member', 'team/api'],
      ['ns-owner', 'member', 'team/web'],
    ] as const)('allows %s as %s on %s', async (id, role, repositoryName) => {
      actAs(id, `${id}@example.com`, role);
      const before = await grantCount();
      await expect(
        createDockerRepositoryGrant({
          data: { userId: 'target', repositoryName, role: 'maintainer' },
        }),
      ).resolves.toMatchObject({ created: true });
      expect(await grantCount()).toBe(before + 1);
    });

    it.each([
      ['maintainer', 'member', 'team/api'],
      ['stranger', 'member', 'team/api'],
      ['repo-owner', 'member', 'team/web'],
      ['ns-owner', 'member', 'other/svc'],
    ] as const)('denies %s as %s on %s', async (id, role, repositoryName) => {
      actAs(id, `${id}@example.com`, role);
      const before = await grantCount();
      await expect(
        createDockerRepositoryGrant({
          data: { userId: 'target', repositoryName, role: 'maintainer' },
        }),
      ).rejects.toThrow('owner of this repository');
      expect(await grantCount()).toBe(before);
    });

    it.each([
      ['admin-a', 'admin'],
      ['ns-owner', 'member'],
    ] as const)('allows %s as %s on namespace team', async (id, role) => {
      actAs(id, `${id}@example.com`, role);
      await expect(
        createDockerRepositoryGrant({
          data: { userId: 'target', namespace: 'Team', role: 'owner' },
        }),
      ).resolves.toMatchObject({ created: true });
      const row = await runSql(
        Sql.readFirst(
          schema.dockerRepositoryGrants,
          fixture.db`SELECT *
FROM "docker_repository_grants"
WHERE "docker_repository_grants"."user_id" = ${'target'}`,
        ),
      );
      expect(row).toMatchObject({
        namespace: 'team',
        repositoryName: null,
        role: 'owner',
        grantedByUserId: id,
      });
    });

    it.each([
      ['repo-owner', 'member'],
      ['maintainer', 'member'],
      ['stranger', 'member'],
    ] as const)('denies %s as %s on namespace team', async (id, role) => {
      actAs(id, `${id}@example.com`, role);
      await expect(
        createDockerRepositoryGrant({
          data: { userId: 'target', namespace: 'Team', role: 'owner' },
        }),
      ).rejects.toThrow('owner of this namespace');
    });

    it('only grants to existing members on existing repositories with exactly one target', async () => {
      await expect(
        createDockerRepositoryGrant({
          data: { userId: 'ghost', repositoryName: 'team/api', role: 'owner' },
        }),
      ).rejects.toThrow('User was not found.');
      await expect(
        createDockerRepositoryGrant({
          data: { userId: 'admin-a', repositoryName: 'team/api', role: 'owner' },
        }),
      ).rejects.toThrow('only be given to members');
      await expect(
        createDockerRepositoryGrant({
          data: { userId: 'target', repositoryName: 'team/missing', role: 'owner' },
        }),
      ).rejects.toThrow('Docker repository was not found.');
      await expect(
        createDockerRepositoryGrant({ data: { userId: 'target', role: 'owner' } }),
      ).rejects.toThrow('Choose either');
      await expect(
        createDockerRepositoryGrant({
          data: { userId: 'target', repositoryName: 'team/api', namespace: 'team', role: 'owner' },
        }),
      ).rejects.toThrow('Choose either');
      await expect(
        createDockerRepositoryGrant({
          data: { userId: 'target', namespace: 'bad/ns', role: 'owner' },
        }),
      ).rejects.toThrow('Namespaces may contain');
      await Promise.all(
        ['.', '..', '-x', 'x-', 'a..b', 'a___b'].map((namespace) =>
          expect(
            createDockerRepositoryGrant({ data: { userId: 'target', namespace, role: 'owner' } }),
          ).rejects.toThrow('Namespaces may contain'),
        ),
      );

      await expect(
        createDockerRepositoryGrant({
          data: { userId: 'target', repositoryName: 'team/api', role: 'root' },
        }),
      ).rejects.toThrow('Expected');
      expect(await grantCount()).toBe(3);
    });

    it('audits creation naming the member, target, and role, and treats duplicates as idempotent', async () => {
      const first = await createDockerRepositoryGrant({
        data: { userId: 'target', repositoryName: 'team/api', role: 'maintainer' },
      });
      const second = await createDockerRepositoryGrant({
        data: { userId: 'target', repositoryName: 'team/api', role: 'maintainer' },
      });
      const namespaceGrant = await createDockerRepositoryGrant({
        data: { userId: 'target', namespace: 'other', role: 'owner' },
      });

      expect(second).toEqual({ id: first.id, created: false });
      const events = await runSql(
        Sql.readRows(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"`,
        ),
      );
      expect(events.map((event) => event.eventType)).toEqual([
        'docker.repository_grant.create',
        'docker.repository_grant.create',
      ]);
      expect(events[0]).toMatchObject({
        actorUserId: 'admin-a',
        actorLabel: 'admin@example.com',
        targetType: 'docker_repository',
        targetId: 'team/api',
        artifactKind: 'docker_image',
        artifactName: 'team/api',
      });
      expect(parseJsonObject(events[0]?.payloadJson ?? '{}')).toEqual({
        grantId: first.id,
        memberUserId: 'target',
        memberEmail: 'target@example.com',
        repositoryName: 'team/api',
        namespace: null,
        role: 'maintainer',
      });
      expect(events[1]).toMatchObject({
        targetType: 'docker_namespace',
        targetId: 'other',
        artifactName: 'other/*',
      });
      expect(parseJsonObject(events[1]?.payloadJson ?? '{}')).toMatchObject({
        grantId: namespaceGrant.id,
        namespace: 'other',
      });
    });
  });

  describe('conflicts and races', () => {
    it('refuses a different role for a member who already has a grant', async () => {
      await expect(
        createDockerRepositoryGrant({
          data: { userId: 'maintainer', repositoryName: 'team/api', role: 'owner' },
        }),
      ).rejects.toThrow(
        'maintainer@example.com already has maintainer access; change the role instead.',
      );
      expect(await grantCount()).toBe(3);
    });

    it('re-selects the grant after a unique index violation from a concurrent request', async () => {
      const original = fixture.db.config.db.batch.bind(fixture.db.config.db);
      let raced = false;
      vi.spyOn(fixture.db.config.db, 'batch').mockImplementation((queries) => {
        if (!raced) {
          raced = true;
          fixture.sqliteDb
            .prepare(
              `INSERT INTO docker_repository_grants (id, user_id, repository_name, role, created_at)
               VALUES ('dgr_raced', 'target', 'team/api', 'maintainer', 100)`,
            )
            .run();
        }

        return original(queries);
      });

      await expect(
        createDockerRepositoryGrant({
          data: { userId: 'target', repositoryName: 'team/api', role: 'maintainer' },
        }),
      ).resolves.toEqual({ id: 'dgr_raced', created: false });
      expect(await grantCount()).toBe(4);
      expect(
        await runSql(
          Sql.readRows(
            schema.auditLogs,
            fixture.db`SELECT *
FROM "audit_logs"`,
          ),
        ),
      ).toHaveLength(0);
    });

    it('reports a conflict when the concurrent grant has a different role', async () => {
      const original = fixture.db.config.db.batch.bind(fixture.db.config.db);
      let raced = false;
      vi.spyOn(fixture.db.config.db, 'batch').mockImplementation((queries) => {
        if (!raced) {
          raced = true;
          fixture.sqliteDb
            .prepare(
              `INSERT INTO docker_repository_grants (id, user_id, repository_name, role, created_at)
               VALUES ('dgr_raced', 'target', 'team/api', 'owner', 100)`,
            )
            .run();
        }

        return original(queries);
      });

      await expect(
        createDockerRepositoryGrant({
          data: { userId: 'target', repositoryName: 'team/api', role: 'maintainer' },
        }),
      ).rejects.toThrow('target@example.com already has owner access; change the role instead.');
    });
  });

  describe('self grants', () => {
    const message = "You can't grant access to yourself; ask another owner or an administrator.";

    it('refuses non-admins creating a grant for themselves', async () => {
      actAs('repo-owner', 'repo-owner@example.com', 'member');
      await expect(
        createDockerRepositoryGrant({
          data: { userId: 'repo-owner', namespace: 'other', role: 'maintainer' },
        }),
      ).rejects.toThrow('owner of this namespace');
      await expect(
        createDockerRepositoryGrant({
          data: { userId: 'ns-owner', repositoryName: 'team/web', role: 'owner' },
        }),
      ).rejects.toThrow('owner of this repository');

      actAs('ns-owner', 'ns-owner@example.com', 'member');
      await expect(
        createDockerRepositoryGrant({
          data: { userId: 'ns-owner', repositoryName: 'team/web', role: 'maintainer' },
        }),
      ).rejects.toThrow(message);
      expect(await grantCount()).toBe(3);
    });

    it('refuses non-admins raising their own role but lets them remove or demote themselves', async () => {
      await runSql(
        fixture.db`INSERT INTO "docker_repository_grants" ${fixture.db.insert({
          id: 'dgr_ns_owner_web',
          userId: 'ns-owner',
          repositoryName: 'team/web',
          role: 'maintainer',
          createdAt: 100,
        })}`,
      );
      actAs('ns-owner', 'ns-owner@example.com', 'member');

      await expect(
        updateDockerRepositoryGrantRole({ data: { grantId: 'dgr_ns_owner_web', role: 'owner' } }),
      ).rejects.toThrow(message);
      await expect(
        deleteDockerRepositoryGrant({ data: { grantId: 'dgr_ns_owner_web' } }),
      ).resolves.toEqual({
        ok: true,
        deleted: true,
      });
      await expect(
        updateDockerRepositoryGrantRole({ data: { grantId: 'dgr_ns_owner', role: 'maintainer' } }),
      ).resolves.toEqual({ ok: true, updated: true });
    });

    it('lets administrators change their own access rules unrestricted', async () => {
      await expect(
        createDockerRepositoryGrant({
          data: { userId: 'target', repositoryName: 'team/api', role: 'owner' },
        }),
      ).resolves.toMatchObject({ created: true });
    });
  });

  describe('candidates', () => {
    it('does not offer a namespace owner their own account', async () => {
      actAs('ns-owner', 'ns-owner@example.com', 'member');
      const candidates = await getDockerGrantCandidates({ data: { repository: 'team/api' } });
      expect(candidates.map((candidate) => candidate.id)).toEqual(['stranger', 'target']);
    });

    it('lists members without a direct grant for managers only', async () => {
      actAs('repo-owner', 'repo-owner@example.com', 'member');
      const candidates = await getDockerGrantCandidates({ data: { repository: 'team/api' } });
      expect(candidates.map((candidate) => candidate.id)).toEqual([
        'ns-owner',
        'stranger',
        'target',
      ]);
      expect(candidates[0]).toEqual({
        id: 'ns-owner',
        email: 'ns-owner@example.com',
        displayName: null,
      });

      actAs('maintainer', 'maintainer@example.com', 'member');
      await expect(getDockerGrantCandidates({ data: { repository: 'team/api' } })).rejects.toThrow(
        'owner of this repository',
      );
      actAs('admin-a', 'admin@example.com', 'admin');
      const all = await getDockerGrantCandidates({ data: { repository: 'team/web' } });
      expect(all).toHaveLength(5);
    });
  });

  describe('user deletion audit', () => {
    it('writes one audit row per grant a user holds', async () => {
      const count = await auditDockerGrantsForUserDeletion(fixture.db, 'ns-owner', {
        actor: { userId: 'admin-a', label: 'admin@example.com' },
        now: 500,
      });
      expect(count).toBe(1);
      const events = await runSql(
        Sql.readRows(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"`,
        ),
      );
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        eventType: 'docker.repository_grant.delete',
        actorUserId: 'admin-a',
        targetType: 'docker_namespace',
        targetId: 'team',
        createdAt: 500,
      });
      expect(parseJsonObject(events[0]?.payloadJson ?? '{}')).toMatchObject({
        memberUserId: 'ns-owner',
        reason: 'user_deleted',
      });
      expect(await auditDockerGrantsForUserDeletion(fixture.db, 'target')).toBe(0);
    });
  });

  describe('update and delete permissions', () => {
    it.each([
      ['admin-a', 'admin', 'dgr_maintainer'],
      ['repo-owner', 'member', 'dgr_maintainer'],
      ['ns-owner', 'member', 'dgr_maintainer'],
      ['ns-owner', 'member', 'dgr_ns_owner'],
    ] as const)('allows %s as %s to update and delete %s', async (id, role, grantId) => {
      actAs(id, `${id}@example.com`, role);
      // The namespace owner grant already is an owner grant, so that update changes nothing.
      await expect(
        updateDockerRepositoryGrantRole({ data: { grantId, role: 'owner' } }),
      ).resolves.toEqual({ ok: true, updated: grantId !== 'dgr_ns_owner' });

      await expect(deleteDockerRepositoryGrant({ data: { grantId } })).resolves.toEqual({
        ok: true,
        deleted: true,
      });
      expect(await grantCount()).toBe(2);
    });

    it.each([
      ['maintainer', 'member', 'dgr_maintainer'],
      ['stranger', 'member', 'dgr_maintainer'],
      ['repo-owner', 'member', 'dgr_ns_owner'],
    ] as const)('denies %s as %s from updating or deleting %s', async (id, role, grantId) => {
      actAs(id, `${id}@example.com`, role);
      await expect(
        updateDockerRepositoryGrantRole({ data: { grantId, role: 'owner' } }),
      ).rejects.toThrow('owner of this');

      await expect(deleteDockerRepositoryGrant({ data: { grantId } })).rejects.toThrow(
        'owner of this',
      );
      expect(await grantCount()).toBe(3);
    });

    it('audits role changes with the previous role and deletions, skipping no-ops and missing grants', async () => {
      await expect(
        updateDockerRepositoryGrantRole({
          data: { grantId: 'dgr_maintainer', role: 'maintainer' },
        }),
      ).resolves.toEqual({ ok: true, updated: false });
      await updateDockerRepositoryGrantRole({ data: { grantId: 'dgr_maintainer', role: 'owner' } });
      await deleteDockerRepositoryGrant({ data: { grantId: 'dgr_maintainer' } });
      await expect(
        deleteDockerRepositoryGrant({ data: { grantId: 'dgr_maintainer' } }),
      ).resolves.toEqual({
        ok: true,
        deleted: false,
      });
      await expect(
        updateDockerRepositoryGrantRole({ data: { grantId: 'missing', role: 'owner' } }),
      ).rejects.toThrow('Grant was not found.');

      const events = await runSql(
        Sql.readRows(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"`,
        ),
      );
      expect(events.map((event) => event.eventType)).toEqual([
        'docker.repository_grant.update',
        'docker.repository_grant.delete',
      ]);
      expect(parseJsonObject(events[0]?.payloadJson ?? '{}')).toMatchObject({
        grantId: 'dgr_maintainer',
        memberEmail: 'maintainer@example.com',
        repositoryName: 'team/api',
        role: 'owner',
        previousRole: 'maintainer',
      });
      expect(parseJsonObject(events[1]?.payloadJson ?? '{}')).toMatchObject({
        role: 'owner',
        memberUserId: 'maintainer',
      });
    });
  });

  describe('listing', () => {
    it('lists direct and namespace grants for a repository with per-row management flags', async () => {
      actAs('repo-owner', 'repo-owner@example.com', 'member');
      const grants = await getRepositoryDockerGrants({ data: { repository: 'team/api' } });
      expect(grants.map((grant) => [grant.id, grant.canManage])).toEqual([
        ['dgr_maintainer', true],
        ['dgr_ns_owner', false],
        ['dgr_repo_owner', true],
      ]);
      expect(await getRepositoryDockerGrants({ data: { repository: 'other/svc' } })).toEqual([]);
    });

    it('lists namespace grants and lets only administrators and the user read a user list', async () => {
      const namespaceGrants = await getNamespaceDockerGrants({ data: { namespace: 'team' } });
      expect(namespaceGrants.map((grant) => grant.id)).toEqual(['dgr_ns_owner']);

      actAs('stranger', 'stranger@example.com', 'member');
      await expect(getUserDockerGrants({ data: { userId: 'repo-owner' } })).rejects.toThrow(
        'requires an administrator',
      );
      actAs('repo-owner', 'repo-owner@example.com', 'member');
      const own = await getUserDockerGrants({ data: { userId: 'repo-owner' } });
      expect(own).toMatchObject([
        { id: 'dgr_repo_owner', repositoryName: 'team/api', role: 'owner', canManage: true },
      ]);
    });

    it('reads only repositories of the granted namespaces', async () => {
      actAs('ns-owner', 'ns-owner@example.com', 'member');
      fixture.sqlStatements.length = 0;
      await getMyDockerAccess();
      expect(
        fixture.sqlStatements.filter((statement) => statement.includes('"docker_repositories"')),
      ).toEqual([expect.stringContaining('"docker_repositories"."namespace" IN')]);
    });

    it('rejects a namespace too long for a credential that covers it', async () => {
      const namespace = 'n'.repeat(INPUT_LIMITS.target - 1);
      await expect(getNamespaceDockerGrants({ data: { namespace } })).rejects.toThrow('Namespace');
      await expect(
        getNamespaceDockerGrants({ data: { namespace: namespace.slice(1) } }),
      ).resolves.toEqual([]);
    });

    it('reports the signed-in user access with covered repositories', async () => {
      actAs('ns-owner', 'ns-owner@example.com', 'member');
      await expect(getMyDockerAccess()).resolves.toEqual({
        repositories: [],
        namespaces: ['team'],
        coveredRepositories: ['team/api', 'team/web'],
        deleteEnabled: true,
      });
      actAs('stranger', 'stranger@example.com', 'member');
      await expect(getMyDockerAccess()).resolves.toEqual({
        repositories: [],
        namespaces: [],
        coveredRepositories: [],
        deleteEnabled: true,
      });
    });

    it('writes no phantom audit event when a Docker grant disappears before update or delete, and aborts when actor loses authority', async () => {
      await runSql(
        fixture.db`INSERT INTO "docker_repository_grants" ${fixture.db.insert({
          id: 'dgr_race_test',
          userId: 'stranger',
          repositoryName: 'team/web',
          role: 'maintainer',
        })}`,
      );
      const base = makeDatabase(fixture.db, createUnusedD1());
      let raceDelete = true;
      const racingDeleteDb = Layer.succeed(
        Database,
        Database.of({
          ...base,
          query: (operation, runQuery) =>
            raceDelete &&
            (operation === 'dockerRepositoryGrants.updateRoleBatch' ||
              operation === 'dockerRepositoryGrants.deleteBatch')
              ? Effect.promise(() => {
                  raceDelete = false;
                  return runSql(
                    fixture.db`DELETE FROM "docker_repository_grants" WHERE "docker_repository_grants"."id" = ${'dgr_race_test'}`,
                  );
                }).pipe(Effect.andThen(base.query(operation, runQuery)))
              : base.query(operation, runQuery),
        }),
      );
      await expect(
        runWithLayer(
          updateDockerRepositoryGrantRoleHandler({ grantId: 'dgr_race_test', role: 'owner' }),
          Layer.merge(
            testLayer({ db: fixture.db, user: serverFunctionMocks.user }),
            racingDeleteDb,
          ),
        ),
      ).rejects.toThrow('Grant was not found.');

      raceDelete = true;
      await runSql(
        fixture.db`INSERT INTO "docker_repository_grants" ${fixture.db.insert({
          id: 'dgr_race_test',
          userId: 'stranger',
          repositoryName: 'team/web',
          role: 'maintainer',
        })}`,
      );
      await expect(
        runWithLayer(
          deleteDockerRepositoryGrantHandler({ grantId: 'dgr_race_test' }),
          Layer.merge(
            testLayer({ db: fixture.db, user: serverFunctionMocks.user }),
            racingDeleteDb,
          ),
        ),
      ).resolves.toEqual({ ok: true, deleted: false });

      const events = await runSql(
        Sql.readRows(schema.auditLogs, fixture.db`SELECT * FROM "audit_logs"`),
      );
      expect(events).toEqual([]);

      // Concurrent actor owner-grant revocation aborts createBatch atomically.
      actAs('repo-owner', 'repo-owner@example.com', 'member');
      const racingRevokeDb = Layer.succeed(
        Database,
        Database.of({
          ...base,
          query: (operation, runQuery) =>
            operation === 'dockerRepositoryGrants.createBatch'
              ? Effect.promise(() =>
                  runSql(
                    fixture.db`DELETE FROM "docker_repository_grants" WHERE "docker_repository_grants"."id" = ${'dgr_repo_owner'}`,
                  ),
                ).pipe(Effect.andThen(base.query(operation, runQuery)))
              : base.query(operation, runQuery),
        }),
      );
      await expect(
        runWithLayer(
          createDockerRepositoryGrantHandler({
            userId: 'stranger',
            repositoryName: 'team/api',
            role: 'owner',
          }),
          Layer.merge(
            testLayer({ db: fixture.db, user: serverFunctionMocks.user }),
            racingRevokeDb,
          ),
        ),
      ).rejects.toThrow('You need to be an owner of this repository to manage its access.');

      const inserted = await runSql(
        Sql.readRows(
          schema.dockerRepositoryGrants,
          fixture.db`SELECT * FROM "docker_repository_grants" WHERE "docker_repository_grants"."user_id" = ${'stranger'}`,
        ),
      );
      expect(inserted).toEqual([]);
    });
  });
});

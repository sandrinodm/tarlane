import type { HandlerError } from '@/server/runtime/thrown.server.ts';
import type { TestServicesRuntime, testServices } from '@/test/runtime.ts';
import type { RegistryManagementFixture } from '@/test/test-utils.ts';
import type { Layer } from 'effect';

import { payload } from '@/app/inputs.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { toThrown } from '@/server/runtime/thrown.server.ts';
import { makeTestServicesRuntime } from '@/test/runtime.ts';
import { createRegistryManagementFixture, seedRegistryUser, seedRows } from '@/test/test-utils.ts';
import { tokenPrefixForSecret } from '@tarlane/credentials';
import * as schema from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { Effect, Exit, Schema } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import {
  createDockerCredentialHandler,
  listDockerCredentialsHandler,
  MAX_ACTIVE_DOCKER_CREDENTIALS_PER_USER,
  revokeDockerCredentialHandler,
} from './operations.server.ts';

const parseJsonObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

const serverFunctionMocks = {
  user: {
    id: 'operator-a',
    email: 'operator@example.com',
    displayName: null,
    role: 'admin' as 'admin' | 'member',
  },
};

/**
 * Blank optional text fields the server schema expects from the form.
 */
const blank = { description: '', repositoryTarget: '' };

describe('docker credential functions', () => {
  let fixture: RegistryManagementFixture;

  // One runtime per test: the deterministic ids keep counting across calls (a fresh
  // `Ids.layerTest` per call restarts at 1, so two credentials created in one test would
  // collide on id and hash). The signed-in user is swapped per call.
  let runtime: TestServicesRuntime;
  const run = async <A>(
    effect: Effect.Effect<
      A,
      HandlerError,
      CurrentUser | Layer.Success<ReturnType<typeof testServices>>
    >,
    user: typeof serverFunctionMocks.user | null,
  ): Promise<A> => {
    const exit = await runtime.runPromiseExit(
      effect.pipe(Effect.provide(CurrentUser.layerTest(user))),
    );
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }

    throw toThrown(exit.cause);
  };
  const createDockerCredential = (
    input: { data: unknown },
    user: typeof serverFunctionMocks.user | null = serverFunctionMocks.user,
  ) => run(createDockerCredentialHandler(input.data), user);
  const listDockerCredentials = (
    input?: { data?: unknown },
    user: typeof serverFunctionMocks.user | null = serverFunctionMocks.user,
  ) => run(listDockerCredentialsHandler(input?.data), user);
  const revokeDockerCredential = (
    input: { data: unknown },
    user: typeof serverFunctionMocks.user | null = serverFunctionMocks.user,
  ) => run(revokeDockerCredentialHandler(input.data), user);

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    runtime = makeTestServicesRuntime({ db: fixture.db });
    await seedRegistryUser(fixture.db, serverFunctionMocks.user);
  });

  afterEach(async () => {
    await runtime.dispose();
    fixture.close();
    serverFunctionMocks.user.role = 'admin';
  });

  /**
   * Reads the stored grants of a credential as entity:target:action strings.
   */
  async function storedGrants(credentialId: string) {
    const rows = await runSql(
      Sql.rows(
        {
          entity: schema.dockerCredentialScopes.fields.entity,
          target: schema.dockerCredentialScopes.fields.target,
          action: schema.dockerCredentialScopes.fields.action,
        },
        fixture.db`SELECT "docker_credential_scopes"."entity", "docker_credential_scopes"."target", "docker_credential_scopes"."action"
FROM "docker_credential_scopes"
WHERE "docker_credential_scopes"."credential_id" = ${credentialId}`,
      ),
    );
    return rows.map((row) => `${row.entity}:${row.target}:${row.action}`).toSorted();
  }

  it('always grants pull alongside push or delete', async () => {
    const created = await createDockerCredential({
      data: { ...blank, name: 'Pusher', repositoryTarget: 'team/api', actions: ['push', 'delete'] },
    });
    expect(await storedGrants(created.id)).toEqual([
      'repository:team/api:delete',
      'repository:team/api:pull',
      'repository:team/api:push',
    ]);
  });

  it('adds a registry catalog grant for administrators', async () => {
    const created = await createDockerCredential({
      data: { ...blank, name: 'Lister', actions: ['pull'], catalog: true },
    });
    const catalogOnly = await createDockerCredential({
      data: { ...blank, name: 'Catalog only', actions: [], catalog: true },
    });

    expect(await storedGrants(created.id)).toEqual([
      'registry:catalog:catalog',
      'repository:*:pull',
    ]);
    expect(await storedGrants(catalogOnly.id)).toEqual(['registry:catalog:catalog']);
    await expect(
      createDockerCredential({ data: { ...blank, name: 'Nothing', actions: [] } }),
    ).rejects.toThrow('Select at least one grant.');
  });

  it('creates a catalog-only credential from the dashboard form value', async () => {
    const fields = {
      ...blank,
      name: 'Catalog only',
      catalog: 'true',
      expiresInDays: '',
    };
    const created = await createDockerCredential({
      data: payload('createDockerCredential', fields, new URLSearchParams(fields)),
    });
    expect(await storedGrants(created.id)).toEqual(['registry:catalog:catalog']);
  });

  it('limits members without grants to pull-only credentials', async () => {
    serverFunctionMocks.user.role = 'member';
    const message =
      'You can only create push or delete credentials for repositories you have access to.';

    await Promise.all(
      [
        { ...blank, name: 'Push', actions: ['pull', 'push'] },
        { ...blank, name: 'Delete', actions: ['delete'] },
        { ...blank, name: 'Push team', repositoryTarget: 'team/api', actions: ['push'] },
        { ...blank, name: 'Push namespace', repositoryTarget: 'team/*', actions: ['push'] },
      ].map((data) => expect(createDockerCredential({ data })).rejects.toThrow(message)),
    );

    await expect(
      createDockerCredential({
        data: { ...blank, name: 'Catalog', actions: ['pull'], catalog: true },
      }),
    ).rejects.toThrow('This action requires an administrator');
    expect(
      await runSql(
        Sql.readRows(
          schema.dockerCredentials,
          fixture.db`SELECT *
FROM "docker_credentials"`,
        ),
      ),
    ).toHaveLength(0);

    const created = await createDockerCredential({
      data: { ...blank, name: 'Pull', actions: ['pull'] },
    });
    expect(await storedGrants(created.id)).toEqual(['repository:*:pull']);
  });

  it('lets members create push and delete credentials only where their grants cover the target', async () => {
    serverFunctionMocks.user.role = 'member';
    await runSql(fixture.db`UPDATE "users" SET "role" = ${'member'}
WHERE "users"."id" = ${'operator-a'}`);
    await runSql(
      fixture.db.batch(
        [
          {
            id: 'dgr_repo',
            userId: 'operator-a',
            repositoryName: null,
            namespace: 'team',
            role: 'maintainer',
            createdAt: 100,
          },
        ].map(
          (record) =>
            fixture.db`INSERT INTO "docker_repository_grants" ${fixture.db.insert(record)}`,
        ),
      ),
    );
    await runSql(
      fixture.db`INSERT INTO "docker_repositories" ${fixture.db.insert({
        name: 'solo/app',
        normalizedName: 'solo/app',
        namespace: 'solo',
        createdAt: 100,
        updatedAt: 100,
      })}`,
    );
    await runSql(
      fixture.db`INSERT INTO "docker_repository_grants" ${fixture.db.insert({
        id: 'dgr_direct',
        userId: 'operator-a',
        repositoryName: 'solo/app',
        namespace: null,
        role: 'owner',
        createdAt: 100,
      })}`,
    );
    const message =
      'You can only create push or delete credentials for repositories you have access to.';

    const viaNamespace = await createDockerCredential({
      data: { ...blank, name: 'NS', repositoryTarget: 'team/*', actions: ['push', 'delete'] },
    });
    const repositoryInNamespace = await createDockerCredential({
      data: { ...blank, name: 'Repo in NS', repositoryTarget: 'team/api', actions: ['push'] },
    });
    const direct = await createDockerCredential({
      data: { ...blank, name: 'Direct', repositoryTarget: 'solo/app', actions: ['delete'] },
    });

    expect(await storedGrants(viaNamespace.id)).toEqual([
      'repository:team/*:delete',
      'repository:team/*:pull',
      'repository:team/*:push',
    ]);
    expect(await storedGrants(repositoryInNamespace.id)).toEqual([
      'repository:team/api:pull',
      'repository:team/api:push',
    ]);
    expect(await storedGrants(direct.id)).toEqual([
      'repository:solo/app:delete',
      'repository:solo/app:pull',
    ]);

    // A repository grant does not cover the whole namespace. Wildcards and the catalog stay
    // admin-only.
    await Promise.all(
      ['solo/*', 'solo/other', 'other/api', '*'].map((target) =>
        expect(
          createDockerCredential({
            data: { ...blank, name: 'Nope', repositoryTarget: target, actions: ['push'] },
          }),
        ).rejects.toThrow(message),
      ),
    );

    await expect(
      createDockerCredential({ data: { ...blank, name: 'Nope', actions: ['push'] } }),
    ).rejects.toThrow(message);
    await expect(
      createDockerCredential({
        data: {
          ...blank,
          name: 'Catalog',
          repositoryTarget: 'team/*',
          actions: ['push'],
          catalog: true,
        },
      }),
    ).rejects.toThrow('This action requires an administrator');
  });

  it('normalizes and validates credential repository targets for every role', async () => {
    const created = await createDockerCredential({
      data: { ...blank, name: 'Upper', repositoryTarget: ' Team/API ', actions: ['push'] },
    });
    const namespace = await createDockerCredential({
      data: { ...blank, name: 'NS', repositoryTarget: 'Team/*', actions: ['pull'] },
    });
    expect(await storedGrants(created.id)).toEqual([
      'repository:team/api:pull',
      'repository:team/api:push',
    ]);
    expect(await storedGrants(namespace.id)).toEqual(['repository:team/*:pull']);

    await Promise.all(
      [
        'team*',
        'team/*/x',
        '/*',
        '.',
        'team//api',
        '-x/api',
        'a/b/*',
        'team/api/',
        '*/api',
        '**',
      ].map((target) =>
        expect(
          createDockerCredential({
            data: { ...blank, name: 'Bad', repositoryTarget: target, actions: ['pull'] },
          }),
        ).rejects.toThrow('Enter a repository such as team/api'),
      ),
    );

    expect(
      await runSql(
        Sql.readRows(
          schema.dockerCredentials,
          fixture.db`SELECT *
FROM "docker_credentials"`,
        ),
      ),
    ).toHaveLength(2);
  });

  it('creates Docker credentials with pull and push grants without storing the secret', async () => {
    const created = await createDockerCredential({
      data: {
        name: 'Docker CI',
        description: '',
        repositoryTarget: 'team/api',
        actions: ['pull'],
        expiresInDays: null,
      },
    });
    expect(created.id).toMatch(/^dck_[A-Za-z0-9]{21}$/);
    const credential = await runSql(
      Sql.readFirst(
        schema.dockerCredentials,
        fixture.db`SELECT *
FROM "docker_credentials"
WHERE "docker_credentials"."id" = ${created.id}`,
      ),
    );
    expect(credential?.tokenHash).not.toBe(created.secret);
    expect(credential?.tokenMask).toBe(created.mask);

    const scopes = await runSql(
      Sql.rows(
        {
          action: schema.dockerCredentialScopes.fields.action,
          target: schema.dockerCredentialScopes.fields.target,
        },
        fixture.db`SELECT "docker_credential_scopes"."action", "docker_credential_scopes"."target"
FROM "docker_credential_scopes"
WHERE "docker_credential_scopes"."credential_id" = ${created.id}`,
      ),
    );
    expect(scopes).toEqual([{ action: 'pull', target: 'team/api' }]);
    const audit = await runSql(
      Sql.first(
        {
          eventType: schema.auditLogs.fields.eventType,
          actorUserId: schema.auditLogs.fields.actorUserId,
          targetType: schema.auditLogs.fields.targetType,
          targetId: schema.auditLogs.fields.targetId,
          artifactKind: schema.auditLogs.fields.artifactKind,
          artifactName: schema.auditLogs.fields.artifactName,
          payloadJson: schema.auditLogs.fields.payloadJson,
        },
        fixture.db`SELECT "audit_logs"."event_type" AS "eventType",
  "audit_logs"."actor_user_id" AS "actorUserId",
  "audit_logs"."target_type" AS "targetType",
  "audit_logs"."target_id" AS "targetId",
  "audit_logs"."artifact_kind" AS "artifactKind",
  "audit_logs"."artifact_name" AS "artifactName",
  "audit_logs"."payload_json" AS "payloadJson"
FROM "audit_logs"
WHERE "audit_logs"."target_id" = ${created.id}`,
      ),
    );
    expect(audit).toMatchObject({
      eventType: 'docker.credential.create',
      actorUserId: serverFunctionMocks.user.id,
      targetType: 'docker_credential',
      targetId: created.id,
      artifactKind: 'docker_image',
      artifactName: 'team/api',
    });
    expect(parseJsonObject(audit?.payloadJson ?? '{}')).toMatchObject({
      ownerUserId: serverFunctionMocks.user.id,
      name: 'Docker CI',
      target: 'team/api',
      actions: ['pull'],
    });
    expect(audit?.payloadJson).not.toContain(created.secret);
  });

  it('lists Docker credentials with lifecycle metadata and explicit grants', async () => {
    const created = await createDockerCredential({
      data: {
        name: 'Docker CI',
        description: '',
        repositoryTarget: '',
        actions: ['pull', 'push', 'delete'],
        expiresInDays: 30,
      },
    });
    await expect(listDockerCredentials()).resolves.toEqual({
      hasMore: false,
      credentials: [
        {
          createdAt: expect.any(Number),
          expiresAt: expect.any(Number),
          id: created.id,
          ownerUserId: 'operator-a',
          lastUsedAt: null,
          name: 'Docker CI',
          mask: created.mask,
          kind: 'automation',
          revokedAt: null,
          grants: ['repository:*:delete', 'repository:*:pull', 'repository:*:push'],
        },
      ],
    });
  });

  it('rejects over-long names, descriptions, and targets with clear messages', async () => {
    await expect(
      createDockerCredential({ data: { ...blank, name: 'n'.repeat(81) } }),
    ).rejects.toThrow('Name must be at most 80 characters.');
    await expect(
      createDockerCredential({ data: { ...blank, name: 'ok', description: 'd'.repeat(201) } }),
    ).rejects.toThrow('Description must be at most 200 characters.');
    await expect(
      createDockerCredential({ data: { ...blank, name: 'ok', repositoryTarget: 'a'.repeat(215) } }),
    ).rejects.toThrow('Repository target must be at most 214 characters.');
    await expect(
      runSql(
        Sql.readRows(
          schema.dockerCredentials,
          fixture.db`SELECT *
FROM "docker_credentials"`,
        ),
      ),
    ).resolves.toEqual([]);
  });

  it('pages the credential listing newest first with keyset cursors and keeps grants attached', async () => {
    const owner = serverFunctionMocks.user.id;
    const rows = Array.from({ length: 502 }, (_, index) => ({
      id: `dck_${String(index).padStart(4, '0')}`,
      name: `cred ${index}`,
      tokenPrefix: `p${index}`,
      tokenHash: `h${index}`,
      tokenMask: 'dck_***',
      ownerUserId: owner,
      kind: 'automation' as const,
      cidrWhitelistJson: '[]',
      createdAt: 1000 + index,
      updatedAt: 1000 + index,
    }));
    await seedRows(fixture.db, 'docker_credentials', rows);
    await runSql(
      fixture.db.batch(
        [
          { credentialId: 'dck_0501', entity: 'repository', action: 'pull', target: '*' },
          { credentialId: 'dck_0000', entity: 'repository', action: 'pull', target: '*' },
        ].map(
          (record) =>
            fixture.db`INSERT INTO "docker_credential_scopes" ${fixture.db.insert(record)}`,
        ),
      ),
    );

    const first = await listDockerCredentials({ data: { limit: 200 } });
    expect(first.credentials).toHaveLength(200);
    expect(first.hasMore).toBe(true);
    expect(first.credentials[0]).toMatchObject({ id: 'dck_0501', grants: ['repository:*:pull'] });

    const defaultPage = await listDockerCredentials();
    expect(defaultPage.credentials).toHaveLength(100);
    expect(defaultPage.hasMore).toBe(true);

    /**
     * Collects all credential ids by following keyset cursors until the last page.
     */
    async function collectPages(
      cursor?: { createdAt: number; id: string },
      acc: Array<string> = [],
    ): Promise<Array<string>> {
      const page = await listDockerCredentials({ data: { before: cursor, limit: 200 } });
      acc.push(...page.credentials.map((item) => item.id));
      const last = page.credentials.at(-1);
      if (!page.hasMore || last === undefined) {
        return acc;
      }

      return collectPages({ createdAt: last.createdAt, id: last.id }, acc);
    }

    const seen = await collectPages();
    expect(seen).toHaveLength(502);
    expect(new Set(seen).size).toBe(502);
    expect(seen.at(-1)).toBe('dck_0000');
    const oldest = await listDockerCredentials({
      data: { before: { createdAt: 1001, id: 'dck_0001' }, limit: 5 },
    });
    expect(oldest).toMatchObject({ hasMore: false });
    expect(oldest.credentials.map((item) => item.id)).toEqual(['dck_0000']);
    expect(oldest.credentials[0]?.grants).toEqual(['repository:*:pull']);
  });

  it('breaks createdAt ties by id across page boundaries', async () => {
    const owner = serverFunctionMocks.user.id;
    await seedRows(
      fixture.db,
      'docker_credentials',
      ['c', 'a', 'b'].map((suffix) => ({
        id: `dck_${suffix}`,
        name: suffix,
        tokenPrefix: `p${suffix}`,
        tokenHash: `h${suffix}`,
        tokenMask: 'dck_***',
        ownerUserId: owner,
        kind: 'automation' as const,
        cidrWhitelistJson: '[]',
        createdAt: 5000,
        updatedAt: 5000,
      })),
    );
    const first = await listDockerCredentials({ data: { limit: 2 } });
    expect(first.credentials.map((item) => item.id)).toEqual(['dck_a', 'dck_b']);
    expect(first.hasMore).toBe(true);
    const second = await listDockerCredentials({
      data: { before: { createdAt: 5000, id: 'dck_b' }, limit: 2 },
    });
    expect(second.credentials.map((item) => item.id)).toEqual(['dck_c']);
    expect(second.hasMore).toBe(false);
  });

  it('rejects credentials without any grants', async () => {
    await expect(
      createDockerCredential({
        data: {
          name: 'Docker CI',
          description: '',
          repositoryTarget: '',
          actions: [],
          expiresInDays: null,
        },
      }),
    ).rejects.toThrow('Select at least one grant.');
  });

  it('rejects malformed create and list input', async () => {
    await expect(
      createDockerCredential({ data: { name: 'No description', repositoryTarget: '' } }),
    ).rejects.toThrow('description');
    await expect(
      createDockerCredential({ data: { ...blank, name: 'Bad', actions: ['admin'] } }),
    ).rejects.toThrow('actions');
    await expect(
      createDockerCredential({ data: { ...blank, name: 'Bad', actions: [] } }),
    ).rejects.toThrow('Select at least one grant.');
    await Promise.all(
      [0, 366, 1.5].map((expiresInDays) =>
        expect(
          createDockerCredential({ data: { ...blank, name: 'Bad', expiresInDays } }),
        ).rejects.toThrow('expiresInDays'),
      ),
    );

    await expect(listDockerCredentials({ data: { limit: 0 } })).rejects.toThrow('limit');
    await expect(listDockerCredentials({ data: { limit: 501 } })).rejects.toThrow('limit');
    await expect(
      listDockerCredentials({ data: { before: { createdAt: 1.5, id: 'x' } } }),
    ).rejects.toThrow('before');
    await expect(
      listDockerCredentials({ data: { before: { createdAt: 1, id: '' } } }),
    ).rejects.toThrow('before');
    await expect(listDockerCredentials({ data: null })).rejects.toThrow('Expected');
    expect(
      await runSql(
        Sql.readRows(
          schema.dockerCredentials,
          fixture.db`SELECT *
FROM "docker_credentials"`,
        ),
      ),
    ).toHaveLength(0);
  });

  it('applies the form defaults: pull and push, no catalog, no expiry', async () => {
    const created = await createDockerCredential({ data: { ...blank, name: ' Defaults ' } });
    expect(await storedGrants(created.id)).toEqual(['repository:*:pull', 'repository:*:push']);
    const row = await runSql(
      Sql.readFirst(
        schema.dockerCredentials,
        fixture.db`SELECT *
FROM "docker_credentials"
WHERE "docker_credentials"."id" = ${created.id}`,
      ),
    );
    expect(row).toMatchObject({ name: 'Defaults', description: null, expiresAt: null });
  });

  it('validates input before the user check and redirects anonymous requests before any query', async () => {
    await expect(createDockerCredential({ data: { ...blank, name: '' } }, null)).rejects.toThrow(
      'name',
    );
    await expect(revokeDockerCredential({ data: { credentialId: '' } }, null)).rejects.toThrow(
      'credentialId',
    );
    await expect(listDockerCredentials({ data: { limit: 0 } }, null)).rejects.toThrow('limit');
    expect(
      fixture.sqlStatements.filter((statement) => /docker_credential|audit_logs/.test(statement)),
    ).toEqual([]);

    await expect(
      createDockerCredential({ data: { ...blank, name: 'ci' } }, null),
    ).rejects.toMatchObject({
      options: { to: '/login' },
    });
    await expect(
      revokeDockerCredential({ data: { credentialId: 'c' } }, null),
    ).rejects.toMatchObject({
      options: { to: '/login' },
    });
    await expect(listDockerCredentials(undefined, null)).rejects.toMatchObject({
      options: { to: '/login' },
    });
    expect(
      fixture.sqlStatements.filter((statement) => /docker_credential|audit_logs/.test(statement)),
    ).toEqual([]);
  });

  it('stores only the SHA-256 hash and the mask of the secret it returns once', async () => {
    const created = await createDockerCredential({ data: { ...blank, name: 'Once' } });
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(created.secret));
    const hash = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    const row = await runSql(
      Sql.readFirst(
        schema.dockerCredentials,
        fixture.db`SELECT *
FROM "docker_credentials"
WHERE "docker_credentials"."id" = ${created.id}`,
      ),
    );
    expect(created.secret).toMatch(/^dck_[A-Za-z0-9_-]{40}$/);
    expect(created.id).toMatch(/^dck_[A-Za-z0-9]{21}$/);
    expect(row).toMatchObject({
      tokenHash: hash,
      tokenMask: created.mask,
      tokenPrefix: tokenPrefixForSecret(created.secret),
    });
    expect(JSON.stringify(row)).not.toContain(created.secret);
  });

  it('writes nothing when a member is denied the catalog grant', async () => {
    serverFunctionMocks.user.role = 'member';

    await expect(
      createDockerCredential({ data: { ...blank, name: 'Catalog', actions: [], catalog: true } }),
    ).rejects.toThrow('This action requires an administrator');
    expect(
      fixture.sqlStatements.filter((statement) => /docker_credential|audit_logs/.test(statement)),
    ).toEqual([]);
  });

  it('lets members revoke only their own credentials', async () => {
    const own = await createDockerCredential({
      data: { ...blank, name: 'Own', actions: ['pull'] },
    });
    await seedRegistryUser(fixture.db, { id: 'user-b', email: 'b@example.com', displayName: null });
    await runSql(
      fixture.db`INSERT INTO "docker_credentials" ${fixture.db.insert({
        id: 'dck_other',
        name: 'Other',
        tokenPrefix: 'dck_other',
        tokenHash: 'hash-other',
        tokenMask: 'dck_oth...her',
        ownerUserId: 'user-b',
        createdAt: 100,
        updatedAt: 100,
      })}`,
    );
    serverFunctionMocks.user.role = 'member';

    await expect(revokeDockerCredential({ data: { credentialId: 'dck_other' } })).rejects.toThrow(
      'This action requires an administrator',
    );
    const other = await runSql(
      Sql.first(
        { revokedAt: schema.dockerCredentials.fields.revokedAt },
        fixture.db`SELECT "docker_credentials"."revoked_at" AS "revokedAt"
FROM "docker_credentials"
WHERE "docker_credentials"."id" = ${'dck_other'}`,
      ),
    );
    expect(other?.revokedAt).toBeNull();

    await expect(revokeDockerCredential({ data: { credentialId: own.id } })).resolves.toEqual({
      ok: true,
    });
  });

  it('revokes only the selected Docker credential', async () => {
    const created = await createDockerCredential({
      data: {
        name: 'Docker CI',
        description: '',
        repositoryTarget: '',
        actions: ['pull', 'push'],
        expiresInDays: null,
      },
    });
    await revokeDockerCredential({ data: { credentialId: created.id } });

    const credential = await runSql(
      Sql.first(
        { revokedAt: schema.dockerCredentials.fields.revokedAt },
        fixture.db`SELECT "docker_credentials"."revoked_at" AS "revokedAt"
FROM "docker_credentials"
WHERE "docker_credentials"."id" = ${created.id}`,
      ),
    );
    expect(credential?.revokedAt).toEqual(expect.any(Number));
    const audit = await runSql(
      Sql.first(
        {
          eventType: schema.auditLogs.fields.eventType,
          actorUserId: schema.auditLogs.fields.actorUserId,
          targetType: schema.auditLogs.fields.targetType,
          targetId: schema.auditLogs.fields.targetId,
          payloadJson: schema.auditLogs.fields.payloadJson,
        },
        fixture.db`SELECT "audit_logs"."event_type" AS "eventType",
  "audit_logs"."actor_user_id" AS "actorUserId",
  "audit_logs"."target_type" AS "targetType",
  "audit_logs"."target_id" AS "targetId",
  "audit_logs"."payload_json" AS "payloadJson"
FROM "audit_logs"
WHERE "audit_logs"."event_type" = ${'docker.credential.revoke'}`,
      ),
    );
    expect(audit).toMatchObject({
      eventType: 'docker.credential.revoke',
      actorUserId: serverFunctionMocks.user.id,
      targetType: 'docker_credential',
      targetId: created.id,
    });
    expect(parseJsonObject(audit?.payloadJson ?? '{}')).toMatchObject({
      ownerUserId: serverFunctionMocks.user.id,
    });
  });

  it('does not overwrite revoked_at or emit duplicate audit events when re-revoking a Docker credential', async () => {
    await runSql(
      fixture.db`INSERT INTO "docker_credentials" ${fixture.db.insert({
        id: 'dck_already_revoked',
        name: 'Revoked Docker',
        tokenPrefix: 'dck_ar',
        tokenHash: 'hash-dck-ar',
        tokenMask: 'dck_ar...ar',
        ownerUserId: serverFunctionMocks.user.id,
        revokedAt: 450,
        createdAt: 100,
        updatedAt: 450,
      })}`,
    );

    await revokeDockerCredential({ data: { credentialId: 'dck_already_revoked' } });

    const row = await runSql(
      Sql.first(
        { revokedAt: schema.dockerCredentials.fields.revokedAt },
        fixture.db`SELECT "docker_credentials"."revoked_at" AS "revokedAt"
FROM "docker_credentials"
WHERE "docker_credentials"."id" = ${'dck_already_revoked'}`,
      ),
    );
    expect(row?.revokedAt).toBe(450);
    const events = await runSql(
      Sql.readRows(
        schema.auditLogs,
        fixture.db`SELECT * FROM "audit_logs" WHERE "audit_logs"."target_id" = ${'dck_already_revoked'}`,
      ),
    );
    expect(events).toEqual([]);
  });

  it('enforces the per-user active Docker credential cap', async () => {
    const activeRows = Array.from(
      { length: MAX_ACTIVE_DOCKER_CREDENTIALS_PER_USER },
      (_, index) => ({
        id: `dck_cap_${String(index).padStart(2, '0')}`,
        name: `Docker ${index}`,
        tokenPrefix: `dck_p_${index}`,
        tokenHash: `hash-dck-${index}`,
        tokenMask: 'dck_cap...cap',
        ownerUserId: serverFunctionMocks.user.id,
        createdAt: 1000 + index,
        updatedAt: 1000 + index,
      }),
    );
    await runSql(
      fixture.db.batch(
        Sql.chunk(activeRows, 5).map(
          (chunk) =>
            fixture.db`INSERT INTO "docker_credentials" ${fixture.db.insert(Sql.nonEmpty(chunk))}`,
        ),
      ),
    );

    await expect(
      createDockerCredential({ data: { ...blank, name: 'Over limit', actions: ['pull'] } }),
    ).rejects.toThrow(`at most ${MAX_ACTIVE_DOCKER_CREDENTIALS_PER_USER} active Docker tokens`);
  });
});

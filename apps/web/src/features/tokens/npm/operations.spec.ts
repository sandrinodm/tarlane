import type { HandlerError } from '@/server/runtime/thrown.server.ts';
import type { TestServicesRuntime, testServices } from '@/test/runtime.ts';
import type { RegistryManagementFixture } from '@/test/test-utils.ts';
import type { Layer } from 'effect';

import { getRegistryManagementHandler } from '@/features/registry/operations.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { toThrown } from '@/server/runtime/thrown.server.ts';
import { makeTestServicesRuntime } from '@/test/runtime.ts';
import {
  createRegistryManagementFixture,
  seedRegistryPackage,
  seedRegistryUser,
} from '@/test/test-utils.ts';
import { tokenPrefixForSecret } from '@tarlane/credentials';
import * as schema from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { Effect, Exit, Schema } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import {
  createTokenHandler,
  listNpmTokensHandler,
  MAX_ACTIVE_NPM_TOKENS_PER_USER,
  revokeTokenHandler,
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

describe('npm token functions', () => {
  let fixture: RegistryManagementFixture;
  // One runtime per test: the deterministic ids keep counting across calls (a fresh
  // `Ids.layerTest` per call restarts at 1, so two tokens created in one test would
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
  const createToken = (
    input: { data: unknown },
    user: typeof serverFunctionMocks.user | null = serverFunctionMocks.user,
  ) => run(createTokenHandler(input.data), user);
  const revokeToken = (
    input: { data: unknown },
    user: typeof serverFunctionMocks.user | null = serverFunctionMocks.user,
  ) => run(revokeTokenHandler(input.data), user);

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

  it('creates dashboard token ids without special characters and audits safe token metadata', async () => {
    const created = await createToken({
      data: {
        name: 'CI release',
        description: '',
        readonly: true,
        packageTarget: '',
        expiresInDays: null,
      },
    });
    expect(created.id).toMatch(/^tok_[A-Za-z0-9]{21}$/);
    const audit = await runSql(
      Sql.readFirst(
        schema.auditLogs,
        fixture.db`SELECT *
FROM "audit_logs"
WHERE "audit_logs"."target_id" = ${created.id}`,
      ),
    );
    expect(audit).toMatchObject({
      eventType: 'npm.token.create',
      actorUserId: 'operator-a',
      actorLabel: 'operator@example.com',
      targetType: 'token',
      targetId: created.id,
    });
    const payload = parseJsonObject(audit?.payloadJson ?? '{}');
    expect(payload).toMatchObject({
      ownerUserId: 'operator-a',
      name: 'CI release',
      readonly: true,
      packageTarget: null,
      expiresAt: null,
    });
    expect(payload.secret).toBeUndefined();
    expect(audit?.payloadJson).not.toContain(created.secret);
  });

  it('rejects over-long names, descriptions, and targets with clear messages', async () => {
    const base = {
      name: 'ci',
      description: '',
      readonly: true,
      packageTarget: '',
      expiresInDays: null,
    };
    await expect(createToken({ data: { ...base, name: 'n'.repeat(81) } })).rejects.toThrow(
      'Name must be at most 80 characters.',
    );
    await expect(createToken({ data: { ...base, description: 'd'.repeat(201) } })).rejects.toThrow(
      'Description must be at most 200 characters.',
    );
    await expect(
      createToken({ data: { ...base, packageTarget: 'a'.repeat(215) } }),
    ).rejects.toThrow('Target must be at most 214 characters.');
  });

  it('rejects malformed scopes, empty permissions and out-of-range expiry', async () => {
    await expect(
      createToken({ data: { name: 'ci', scopeType: 'organization', scopeTarget: 'acme' } }),
    ).rejects.toThrow('Use an organization scope like @tarlane.');
    await expect(createToken({ data: { name: 'ci', scopeType: 'organization' } })).rejects.toThrow(
      'Use an organization scope like @tarlane.',
    );
    await expect(
      createToken({ data: { name: 'ci', scopeType: 'package', scopeTarget: 'bad name' } }),
    ).rejects.toThrow('Use a package name like pkg or @scope/pkg.');
    await expect(createToken({ data: { name: 'ci', permissions: [] } })).rejects.toThrow(
      'permissions',
    );
    await expect(createToken({ data: { name: 'ci', permissions: ['admin'] } })).rejects.toThrow(
      'permissions',
    );
    await Promise.all(
      [0, 366, 1.5].map((expiresInDays) =>
        expect(createToken({ data: { name: 'ci', expiresInDays } })).rejects.toThrow(
          'expiresInDays',
        ),
      ),
    );

    await expect(createToken({ data: { name: '   ' } })).rejects.toThrow('name');
    await expect(createToken({ data: 'nope' })).rejects.toThrow('Expected');
    expect(
      await runSql(
        Sql.readRows(
          schema.tokens,
          fixture.db`SELECT *
FROM "npm_tokens"`,
        ),
      ),
    ).toHaveLength(0);
  });

  it('applies the form defaults: read permission, all packages, no expiry, no description', async () => {
    const created = await createToken({ data: { name: ' Defaults ' } });
    const row = await runSql(
      Sql.readFirst(
        schema.tokens,
        fixture.db`SELECT *
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${created.id}`,
      ),
    );
    const scopes = await runSql(
      Sql.readRows(
        schema.tokenScopes,
        fixture.db`SELECT *
FROM "npm_token_scopes"`,
      ),
    );
    expect(row).toMatchObject({
      name: 'Defaults',
      description: null,
      expiresAt: null,
      readonly: 1,
      canRead: 1,
      canPublish: 0,
    });
    expect(scopes.map((scope) => [scope.entity, scope.action, scope.target])).toEqual([
      ['package', 'read', '*'],
    ]);
  });

  it('validates input before the user check and redirects anonymous requests before any query', async () => {
    await expect(createToken({ data: { name: '' } }, null)).rejects.toThrow('name');
    await expect(revokeToken({ data: { tokenId: '' } }, null)).rejects.toThrow('tokenId');
    expect(fixture.sqlStatements.filter((statement) => /npm_tokens/.test(statement))).toEqual([]);

    await expect(createToken({ data: { name: 'ci' } }, null)).rejects.toMatchObject({
      options: { to: '/login' },
    });
    await expect(revokeToken({ data: { tokenId: 'token-a' } }, null)).rejects.toMatchObject({
      options: { to: '/login' },
    });
    expect(
      fixture.sqlStatements.filter((statement) => /npm_tokens|audit_logs/.test(statement)),
    ).toEqual([]);
  });

  it('stores only the SHA-256 hash and the mask of the secret it returns once', async () => {
    const created = await createToken({ data: { name: 'Once' } });
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(created.secret));
    const hash = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    const row = await runSql(
      Sql.readFirst(
        schema.tokens,
        fixture.db`SELECT *
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${created.id}`,
      ),
    );
    expect(created.secret).toMatch(/^npm_[A-Za-z0-9_-]{40}$/);
    expect(row).toMatchObject({
      tokenHash: hash,
      tokenMask: created.mask,
      tokenPrefix: tokenPrefixForSecret(created.secret),
    });
    expect(JSON.stringify(row)).not.toContain(created.secret);
  });

  it('writes nothing when a member is denied before the token is stored', async () => {
    serverFunctionMocks.user.role = 'member';

    await expect(
      createToken({ data: { name: 'CI', permissions: ['publish'], scopeType: 'all' } }),
    ).rejects.toThrow('This action requires an administrator');
    expect(
      fixture.sqlStatements.filter((statement) =>
        /npm_tokens|npm_token_scopes|audit_logs/.test(statement),
      ),
    ).toEqual([]);
  });

  it('creates wildcard grants when a dashboard token has no package target', async () => {
    const created = await createToken({
      data: {
        name: 'Registry reader',
        description: '',
        readonly: true,
        packageTarget: '',
        expiresInDays: null,
      },
    });
    const grants = await runSql(
      Sql.rows(
        {
          entity: schema.tokenScopes.fields.entity,
          action: schema.tokenScopes.fields.action,
          target: schema.tokenScopes.fields.target,
        },
        fixture.db`SELECT "npm_token_scopes"."entity", "npm_token_scopes"."action", "npm_token_scopes"."target"
FROM "npm_token_scopes"
WHERE "npm_token_scopes"."token_id" = ${created.id}`,
      ),
    );
    expect(grants).toEqual([{ entity: 'package', action: 'read', target: '*' }]);
  });

  it('lets explicit all-package scope override legacy package target fields', async () => {
    const created = await createToken({
      data: {
        name: 'Mixed payload token',
        description: '',
        permissions: ['read'],
        scopeType: 'all',
        scopeTarget: '',
        packageTarget: 'legacy-package',
        expiresInDays: null,
      },
    });
    const grants = await runSql(
      Sql.rows(
        {
          entity: schema.tokenScopes.fields.entity,
          action: schema.tokenScopes.fields.action,
          target: schema.tokenScopes.fields.target,
        },
        fixture.db`SELECT "npm_token_scopes"."entity", "npm_token_scopes"."action", "npm_token_scopes"."target"
FROM "npm_token_scopes"
WHERE "npm_token_scopes"."token_id" = ${created.id}`,
      ),
    );
    expect(grants).toEqual([{ entity: 'package', action: 'read', target: '*' }]);
  });

  it.each([
    {
      name: 'read access for all packages',
      input: { permissions: ['read'], scopeType: 'all', scopeTarget: '' },
      expected: [{ entity: 'package', action: 'read', target: '*' }],
      expectedReadonly: true,
      expectedCanRead: true,
      expectedCanPublish: false,
    },
    {
      name: 'publish-only access for all packages',
      input: { permissions: ['publish'], scopeType: 'all', scopeTarget: '' },
      expected: [{ entity: 'package', action: 'publish', target: '*' }],
      expectedReadonly: false,
      expectedCanRead: false,
      expectedCanPublish: true,
    },
    {
      name: 'read and publish access for an organization scope',
      input: {
        permissions: ['read', 'publish'],
        scopeType: 'organization',
        scopeTarget: '@tarlane',
      },
      expected: [
        { entity: 'scope', action: 'read', target: '@tarlane' },
        { entity: 'scope', action: 'publish', target: '@tarlane' },
      ],
      expectedReadonly: false,
      expectedCanRead: true,
      expectedCanPublish: true,
    },
    {
      name: 'publish access for a package',
      input: { permissions: ['publish'], scopeType: 'package', scopeTarget: '@tarlane/pkg' },
      expected: [{ entity: 'package', action: 'publish', target: '@tarlane/pkg' }],
      expectedReadonly: false,
      expectedCanRead: false,
      expectedCanPublish: true,
    },
  ])(
    'creates explicit token grants for $name',
    async ({ expected, expectedCanPublish, expectedCanRead, expectedReadonly, input }) => {
      const created = await createToken({
        data: {
          name: 'Explicit scope token',
          description: '',
          expiresInDays: null,
          ...input,
        },
      });
      const grants = await runSql(
        Sql.rows(
          {
            entity: schema.tokenScopes.fields.entity,
            action: schema.tokenScopes.fields.action,
            target: schema.tokenScopes.fields.target,
          },
          fixture.db`SELECT "npm_token_scopes"."entity", "npm_token_scopes"."action", "npm_token_scopes"."target"
FROM "npm_token_scopes"
WHERE "npm_token_scopes"."token_id" = ${created.id}`,
        ),
      );
      expect(sortGrants(grants)).toEqual(expected);

      const token = await runSql(
        Sql.first(
          {
            readonly: schema.tokens.fields.readonly,
            canRead: schema.tokens.fields.canRead,
            canPublish: schema.tokens.fields.canPublish,
          },
          fixture.db`SELECT "npm_tokens"."readonly", "npm_tokens"."can_read" AS "canRead", "npm_tokens"."can_publish" AS "canPublish"
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${created.id}`,
        ),
      );
      expect(token).toMatchObject({
        readonly: expectedReadonly ? 1 : 0,
        canRead: expectedCanRead ? 1 : 0,
        canPublish: expectedCanPublish ? 1 : 0,
      });

      const audit = await runSql(
        Sql.first(
          { payloadJson: schema.auditLogs.fields.payloadJson },
          fixture.db`SELECT "audit_logs"."payload_json" AS "payloadJson"
FROM "audit_logs"
WHERE "audit_logs"."target_id" = ${created.id}`,
        ),
      );
      expect(parseJsonObject(audit?.payloadJson ?? '{}')).toMatchObject({
        permissions: input.permissions,
        scopeType: input.scopeType,
        scopeTarget: expected.at(0)?.target,
        readonly: expectedReadonly,
        canRead: expectedCanRead,
        canPublish: expectedCanPublish,
      });
    },
  );

  it('lets members create read-only tokens but not publish tokens', async () => {
    serverFunctionMocks.user.role = 'member';

    await expect(
      createToken({
        data: { name: 'Publisher', permissions: ['read', 'publish'], scopeType: 'all' },
      }),
    ).rejects.toThrow('This action requires an administrator');
    await expect(createToken({ data: { name: 'Legacy', readonly: false } })).rejects.toThrow(
      'This action requires an administrator',
    );
    expect(
      await runSql(
        Sql.readRows(
          schema.tokens,
          fixture.db`SELECT *
FROM "npm_tokens"`,
        ),
      ),
    ).toHaveLength(0);

    const created = await createToken({
      data: { name: 'Reader', permissions: ['read'], scopeType: 'all' },
    });
    const row = await runSql(
      Sql.readFirst(
        schema.tokens,
        fixture.db`SELECT *
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${created.id}`,
      ),
    );
    expect(row).toMatchObject({ canRead: 1, canPublish: 0, readonly: 1 });
  });

  it('lets members create publish tokens only for targets their grants cover', async () => {
    serverFunctionMocks.user.role = 'member';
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
    await seedRegistryPackage(fixture.db, { packageName: 'solo', scope: null });
    await runSql(
      fixture.db.batch(
        [
          { id: 'pgr_org', userId: 'operator-a', organizationId: 'org-acme' },
          { id: 'pgr_pkg', userId: 'operator-a', packageName: 'solo' },
        ].map(
          (record) => fixture.db`INSERT INTO "npm_publish_grants" ${fixture.db.insert(record)}`,
        ),
      ),
    );
    const denied = 'You can only create publish tokens for packages you have publish access to.';

    await Promise.all(
      [
        { scopeType: 'package' as const, scopeTarget: '@acme/new-package' },
        { scopeType: 'package' as const, scopeTarget: 'solo' },
        { scopeType: 'organization' as const, scopeTarget: '@acme' },
      ].map(async (data) => {
        const created = await createToken({
          data: { name: 'CI', permissions: ['read', 'publish'], ...data },
        });
        const row = await runSql(
          Sql.readFirst(
            schema.tokens,
            fixture.db`SELECT *
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${created.id}`,
          ),
        );
        expect(row).toMatchObject({ canRead: 1, canPublish: 1, readonly: 0 });
      }),
    );

    await expect(
      createToken({
        data: {
          name: 'CI',
          permissions: ['publish'],
          scopeType: 'package',
          scopeTarget: '@other/pkg',
        },
      }),
    ).rejects.toThrow(denied);
    await expect(
      createToken({
        data: {
          name: 'CI',
          permissions: ['publish'],
          scopeType: 'organization',
          scopeTarget: '@other',
        },
      }),
    ).rejects.toThrow(denied);
    await expect(
      createToken({
        data: { name: 'CI', permissions: ['publish'], scopeType: 'package', scopeTarget: 'other' },
      }),
    ).rejects.toThrow(denied);
    await expect(
      createToken({ data: { name: 'CI', permissions: ['publish'], scopeType: 'all' } }),
    ).rejects.toThrow('This action requires an administrator');
    expect(
      await runSql(
        Sql.readRows(
          schema.tokens,
          fixture.db`SELECT *
FROM "npm_tokens"`,
        ),
      ),
    ).toHaveLength(3);
  });

  it('lowercases token targets before the coverage check and before storing them', async () => {
    serverFunctionMocks.user.role = 'member';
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
    await runSql(
      fixture.db`INSERT INTO "npm_publish_grants" ${fixture.db.insert({ id: 'pgr_org', userId: 'operator-a', organizationId: 'org-acme' })}`,
    );

    const pkg = await createToken({
      data: {
        name: 'CI',
        permissions: ['publish'],
        scopeType: 'package',
        scopeTarget: '@ACME/Widget',
      },
    });
    const org = await createToken({
      data: {
        name: 'CI',
        permissions: ['publish'],
        scopeType: 'organization',
        scopeTarget: '@ACME',
      },
    });

    const targets = await runSql(
      Sql.readRows(
        schema.tokenScopes,
        fixture.db`SELECT *
FROM "npm_token_scopes"`,
      ),
    );
    expect(
      targets.filter((scope) => scope.tokenId === pkg.id).map((scope) => scope.target),
    ).toEqual(['@acme/widget']);
    expect(
      targets.filter((scope) => scope.tokenId === org.id).map((scope) => scope.target),
    ).toEqual(['@acme']);
  });

  it('keeps administrators free to create publish tokens without grants', async () => {
    const created = await createToken({
      data: {
        name: 'CI',
        permissions: ['publish'],
        scopeType: 'package',
        scopeTarget: '@other/pkg',
      },
    });
    expect(created.id).toMatch(/^tok_/);
  });

  it('lets members revoke only their own tokens', async () => {
    serverFunctionMocks.user.role = 'member';
    await seedRegistryUser(fixture.db, { id: 'user-a', email: 'alice@example.com' });
    await runSql(
      fixture.db.batch(
        [
          {
            id: 'token-other',
            name: 'Other CI',
            tokenPrefix: 'prefix-token-other',
            tokenHash: 'hash-token-other',
            tokenMask: 'npm_tok...other',
            ownerUserId: 'user-a',
            createdAt: 100,
            updatedAt: 100,
          },
          {
            id: 'token-own',
            name: 'My CI',
            tokenPrefix: 'prefix-token-own',
            tokenHash: 'hash-token-own',
            tokenMask: 'npm_tok...own',
            ownerUserId: 'operator-a',
            createdAt: 100,
            updatedAt: 100,
          },
        ].map((record) => fixture.db`INSERT INTO "npm_tokens" ${fixture.db.insert(record)}`),
      ),
    );

    await expect(revokeToken({ data: { tokenId: 'token-other' } })).rejects.toThrow(
      'This action requires an administrator',
    );
    await revokeToken({ data: { tokenId: 'token-own' } });

    const rows = await runSql(
      Sql.rows(
        { id: schema.tokens.fields.id, revokedAt: schema.tokens.fields.revokedAt },
        fixture.db`SELECT "npm_tokens"."id", "npm_tokens"."revoked_at" AS "revokedAt"
FROM "npm_tokens"`,
      ),
    );
    expect(rows.find((row) => row.id === 'token-other')?.revokedAt).toBeNull();
    expect(rows.find((row) => row.id === 'token-own')?.revokedAt).not.toBeNull();
  });

  it('audits dashboard token revocation', async () => {
    await seedRegistryUser(fixture.db, { id: 'user-a', email: 'alice@example.com' });
    await runSql(
      fixture.db`INSERT INTO "npm_tokens" ${fixture.db.insert({
        id: 'token-a',
        name: 'CI release',
        tokenPrefix: 'prefix-token-a',
        tokenHash: 'hash-token-a',
        tokenMask: 'npm_tok...ken-a',
        ownerUserId: 'user-a',
        createdAt: 100,
        updatedAt: 100,
      })}`,
    );

    await revokeToken({ data: { tokenId: 'token-a' } });

    const audit = await runSql(
      Sql.readFirst(
        schema.auditLogs,
        fixture.db`SELECT *
FROM "audit_logs"
WHERE "audit_logs"."target_id" = ${'token-a'}`,
      ),
    );
    expect(audit).toMatchObject({
      eventType: 'npm.token.revoke',
      actorUserId: 'operator-a',
      actorLabel: 'operator@example.com',
      targetType: 'token',
      targetId: 'token-a',
    });
    expect(parseJsonObject(audit?.payloadJson ?? '{}')).toMatchObject({ ownerUserId: 'user-a' });
  });

  it('includes token owner user display fields', async () => {
    await seedRegistryUser(fixture.db, {
      id: 'user-a',
      email: 'alice@example.com',
      displayName: 'Alice Admin',
    });
    await runSql(
      fixture.db`INSERT INTO "npm_tokens" ${fixture.db.insert({
        id: 'token-a',
        name: 'CI release',
        tokenPrefix: 'prefix-token-a',
        tokenHash: 'hash-token-a',
        tokenMask: 'npm_tok...ken-a',
        ownerUserId: 'user-a',
        createdAt: 100,
        updatedAt: 100,
      })}`,
    );

    const snapshot = await run(getRegistryManagementHandler(), serverFunctionMocks.user);
    expect(snapshot.tokens[0]).toMatchObject({
      id: 'token-a',
      ownerUserId: 'user-a',
      ownerEmail: 'alice@example.com',
      ownerDisplayName: 'Alice Admin',
    });
  });

  it('does not overwrite revoked_at or emit duplicate audit events when re-revoking an npm token', async () => {
    await runSql(
      fixture.db`INSERT INTO "npm_tokens" ${fixture.db.insert({
        id: 'token-already-revoked',
        name: 'Already revoked',
        tokenPrefix: 'pref-ar',
        tokenHash: 'hash-ar',
        tokenMask: 'npm_ar...ar',
        ownerUserId: 'operator-a',
        kind: 'automation',
        revokedAt: 420,
        createdAt: 100,
        updatedAt: 420,
      })}`,
    );

    await revokeToken({ data: { tokenId: 'token-already-revoked' } });

    const row = await runSql(
      Sql.first(
        { revokedAt: schema.tokens.fields.revokedAt },
        fixture.db`SELECT "npm_tokens"."revoked_at" AS "revokedAt"
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${'token-already-revoked'}`,
      ),
    );
    expect(row?.revokedAt).toBe(420);
    const events = await runSql(
      Sql.readRows(
        schema.auditLogs,
        fixture.db`SELECT * FROM "audit_logs" WHERE "audit_logs"."target_id" = ${'token-already-revoked'}`,
      ),
    );
    expect(events).toEqual([]);
  });

  it('enforces the per-user active npm token cap and supports keyset pagination', async () => {
    const activeRows = Array.from({ length: MAX_ACTIVE_NPM_TOKENS_PER_USER }, (_, index) => ({
      id: `tok_cap_${String(index).padStart(2, '0')}`,
      name: `Token ${index}`,
      tokenPrefix: `pref-${index}`,
      tokenHash: `hash-${index}`,
      tokenMask: 'npm_cap...cap',
      ownerUserId: 'operator-a',
      kind: 'automation' as const,
      createdAt: 1000 + index,
      updatedAt: 1000 + index,
    }));
    await runSql(
      fixture.db.batch(
        Sql.chunk(activeRows, 5).map(
          (chunk) => fixture.db`INSERT INTO "npm_tokens" ${fixture.db.insert(Sql.nonEmpty(chunk))}`,
        ),
      ),
    );

    await expect(
      createToken({ data: { name: 'Over limit', permissions: ['read'], scopeType: 'all' } }),
    ).rejects.toThrow(`at most ${MAX_ACTIVE_NPM_TOKENS_PER_USER} active npm tokens`);

    const page1 = await run(listNpmTokensHandler({ limit: 20 }), serverFunctionMocks.user);
    expect(page1.tokens).toHaveLength(20);
    expect(page1.hasMore).toBe(true);
    const last = page1.tokens.at(-1);
    const page2 = await run(
      listNpmTokensHandler({
        limit: 20,
        before: { createdAt: last?.createdAt ?? 0, id: last?.id ?? '' },
      }),
      serverFunctionMocks.user,
    );
    expect(page2.tokens).toHaveLength(20);
    expect(page2.hasMore).toBe(true);
    expect(page2.tokens[0]?.id).not.toBe(last?.id);
  });
});

function sortGrants<T extends { action: string }>(grants: Array<T>): Array<T> {
  const actionRank = new Map([
    ['read', 0],
    ['publish', 1],
  ]);

  return grants.toSorted(
    (left: T, right: T) =>
      (actionRank.get(left.action) ?? 99) - (actionRank.get(right.action) ?? 99),
  );
}

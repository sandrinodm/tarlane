import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { applySchemaMigrations, db, seedToken, uniqueName } from '../../../test/test-utils.ts';
import { oidcSessionKinds, oidcSessions } from './index.ts';

/**
 * Expiry shared by every OIDC session token fixture.
 */
const SESSION_EXPIRES_AT = 1_900_000_000;

/**
 * Minimal valid session values for one token.
 */
function sessionValues(
  tokenId: string,
  overrides: Partial<Record<keyof typeof oidcSessions.Type, string | number | null>> = {},
) {
  return {
    tokenId,
    provider: 'github',
    providerSubjectHash: uniqueName('subject-hash'),
    repository: 'tarlane/registry',
    expiresAt: SESSION_EXPIRES_AT,
    ...overrides,
  };
}

/**
 * Seeds an OIDC session token with the shared expiry.
 */
async function seedSessionToken() {
  return seedToken({ kind: 'oidc_session', expiresAt: SESSION_EXPIRES_AT });
}

describe('OIDC sessions schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the oidc_sessions table and exposes the kinds', () => {
    expect(oidcSessions.tableName).toBe('npm_oidc_sessions');
    expect(oidcSessionKinds).toEqual(['publish', 'install']);
  });

  it('stores OIDC sessions with kind, metadata, and creation timestamp defaults', async () => {
    const token = await seedSessionToken();
    await runSql(db()`INSERT INTO "npm_oidc_sessions" ${db().insert(sessionValues(token.id))}`);

    const row = await runSql(
      Sql.first(
        {
          kind: oidcSessions.fields.kind,
          clientMetadataJson: oidcSessions.fields.clientMetadataJson,
          createdAt: oidcSessions.fields.createdAt,
        },
        db()`SELECT "npm_oidc_sessions"."kind", "npm_oidc_sessions"."client_metadata_json" AS "clientMetadataJson", "npm_oidc_sessions"."created_at" AS "createdAt"
FROM "npm_oidc_sessions"
WHERE "npm_oidc_sessions"."token_id" = ${token.id}`,
      ),
    );
    expect(row).toEqual({
      kind: 'publish',
      clientMetadataJson: '{}',
      createdAt: expect.any(Number),
    });
  });

  it('stores install sessions from every workload provider', async () => {
    const providers = ['github', 'gitlab', 'circleci', 'vercel'] as const;
    await Promise.all(
      providers.map(async (provider) => {
        const token = await seedSessionToken();
        await expect(
          runSql(
            db()`INSERT INTO "npm_oidc_sessions" ${db().insert(
              sessionValues(token.id, {
                kind: 'install',
                provider,
                clientMetadataJson: '{"deploymentId":"dpl_1"}',
              }),
            )}`,
          ),
        ).resolves.toBeDefined();
      }),
    );
  });

  it('rejects unknown kinds, unknown providers, and invalid client metadata', async () => {
    const invalid: Array<Partial<Record<keyof typeof oidcSessions.Type, string | number | null>>> =
      [{ kind: 'manage' }, { provider: 'bitbucket' }, { clientMetadataJson: 'not-json' }];
    await Promise.all(
      invalid.map(async (overrides) => {
        const token = await seedSessionToken();
        await expect(
          runSql(
            db()`INSERT INTO "npm_oidc_sessions" ${db().insert(sessionValues(token.id, overrides))}`,
          ),
        ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
      }),
    );
  });

  it('uses the token id as the session primary key', async () => {
    const token = await seedSessionToken();
    await runSql(db()`INSERT INTO "npm_oidc_sessions" ${db().insert(sessionValues(token.id))}`);

    await expect(
      runSql(db()`INSERT INTO "npm_oidc_sessions" ${db().insert(sessionValues(token.id))}`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('requires an OIDC session token with matching expiry', async () => {
    const automationToken = await seedToken({ kind: 'automation', expiresAt: SESSION_EXPIRES_AT });
    const oidcToken = await seedSessionToken();
    await expect(
      runSql(db()`INSERT INTO "npm_oidc_sessions" ${db().insert(sessionValues('missing-token'))}`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await expect(
      runSql(
        db()`INSERT INTO "npm_oidc_sessions" ${db().insert(sessionValues(automationToken.id))}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await expect(
      runSql(
        db()`INSERT INTO "npm_oidc_sessions" ${db().insert(sessionValues(oidcToken.id, { expiresAt: SESSION_EXPIRES_AT + 1 }))}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('keeps the token kind and expiry in sync with the session', async () => {
    const token = await seedSessionToken();
    await runSql(db()`INSERT INTO "npm_oidc_sessions" ${db().insert(sessionValues(token.id))}`);

    await expect(
      runSql(db()`UPDATE "npm_tokens" SET "kind" = ${'automation'}
WHERE "npm_tokens"."id" = ${token.id}`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await expect(
      runSql(db()`UPDATE "npm_tokens" SET "expires_at" = ${SESSION_EXPIRES_AT + 1}
WHERE "npm_tokens"."id" = ${token.id}`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await expect(
      runSql(db()`UPDATE "npm_oidc_sessions" SET "expires_at" = ${SESSION_EXPIRES_AT + 1}
WHERE "npm_oidc_sessions"."token_id" = ${token.id}`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('cascades when the token is deleted', async () => {
    const token = await seedSessionToken();
    await runSql(db()`INSERT INTO "npm_oidc_sessions" ${db().insert(sessionValues(token.id))}`);

    await runSql(db()`DELETE FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${token.id}`);

    expect(
      await runSql(
        Sql.first(
          { tokenId: oidcSessions.fields.tokenId },
          db()`SELECT "npm_oidc_sessions"."token_id" AS "tokenId"
FROM "npm_oidc_sessions"
WHERE "npm_oidc_sessions"."token_id" = ${token.id}`,
        ),
      ),
    ).toBeUndefined();
  });
});

import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { applySchemaMigrations, db, seedToken } from '../../../test/test-utils.ts';
import { tokenScopes } from './index.ts';

describe('token scopes schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the token_scopes table', () => {
    expect(tokenScopes.tableName).toBe('npm_token_scopes');
  });

  it('stores grants with a creation timestamp default', async () => {
    const token = await seedToken();
    await runSql(
      db()`INSERT INTO "npm_token_scopes" ${db().insert({ tokenId: token.id, entity: 'package', action: 'read', target: '*' })}`,
    );

    const row = await runSql(
      Sql.first(
        { createdAt: tokenScopes.fields.createdAt },
        db()`SELECT "npm_token_scopes"."created_at" AS "createdAt"
FROM "npm_token_scopes"
WHERE "npm_token_scopes"."token_id" = ${token.id}`,
      ),
    );
    expect(row?.createdAt).toEqual(expect.any(Number));
  });

  it('enforces the token/entity/action/target primary key', async () => {
    const token = await seedToken();
    const values = { tokenId: token.id, entity: 'package', action: 'publish', target: '*' };
    await runSql(db()`INSERT INTO "npm_token_scopes" ${db().insert(values)}`);

    await expect(
      runSql(db()`INSERT INTO "npm_token_scopes" ${db().insert(values)}`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('requires a real token and cascades when the token is deleted', async () => {
    const token = await seedToken();

    await expect(
      runSql(
        db()`INSERT INTO "npm_token_scopes" ${db().insert({ tokenId: 'missing-token', entity: 'package', action: 'read', target: '*' })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await runSql(
      db()`INSERT INTO "npm_token_scopes" ${db().insert({ tokenId: token.id, entity: 'package', action: 'read', target: '*' })}`,
    );
    await runSql(db()`DELETE FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${token.id}`);

    const row = await runSql(
      Sql.first(
        { tokenId: tokenScopes.fields.tokenId },
        db()`SELECT "npm_token_scopes"."token_id" AS "tokenId"
FROM "npm_token_scopes"
WHERE (("npm_token_scopes"."token_id" = ${token.id}) AND ("npm_token_scopes"."entity" = ${'package'}) AND ("npm_token_scopes"."action" = ${'read'}) AND ("npm_token_scopes"."target" = ${'*'}))`,
      ),
    );
    expect(row).toBeUndefined();
  });
});

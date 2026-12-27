import { beforeAll, describe, expect, it } from 'vite-plus/test';

import * as Sql from '../../sql.ts';
import { runSql } from '../../test/client.ts';
import { applySchemaMigrations, db, uniqueName } from '../../test/test-utils.ts';
import { authLogoutTokenReplays } from './index.ts';

describe('auth logout token replays schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the auth_logout_token_replays table', () => {
    expect(authLogoutTokenReplays.tableName).toBe('auth_logout_token_replays');
  });

  it('stores consumed identifiers once per provider, issuer and hash', async () => {
    const jtiHash = uniqueName('jti');
    const row = {
      provider: 'auth0' as const,
      issuer: 'https://example.auth0.com/',
      jtiHash,
      expiresAt: 2_000_000_000,
    };
    await runSql(db()`INSERT INTO "auth_logout_token_replays" ${db().insert(row)}`);

    await expect(
      runSql(db()`INSERT INTO "auth_logout_token_replays" ${db().insert(row)}`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await runSql(
      db()`INSERT INTO "auth_logout_token_replays" ${db().insert({ ...row, provider: 'okta' })}`,
    );

    const stored = await runSql(
      Sql.first(
        { createdAt: authLogoutTokenReplays.fields.createdAt },
        db()`SELECT "auth_logout_token_replays"."created_at" AS "createdAt"
FROM "auth_logout_token_replays"
WHERE (("auth_logout_token_replays"."jti_hash" = ${jtiHash}) AND ("auth_logout_token_replays"."provider" = ${'auth0'}))`,
      ),
    );
    expect(stored?.createdAt).toEqual(expect.any(Number));
  });

  it('rejects providers other than okta and auth0', async () => {
    await expect(
      runSql(db()`INSERT INTO "auth_logout_token_replays" ("provider", "issuer", "jti_hash", "expires_at")
VALUES (${'google'}, ${'i'}, ${uniqueName('jti')}, ${1})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('marks rows completed by default and rejects unknown statuses', async () => {
    const jtiHash = uniqueName('jti');
    await runSql(
      db()`INSERT INTO "auth_logout_token_replays" ${db().insert({ provider: 'okta', issuer: 'i', jtiHash, expiresAt: 1 })}`,
    );

    const row = await runSql(
      Sql.first(
        {
          status: authLogoutTokenReplays.fields.status,
          target: authLogoutTokenReplays.fields.targetUserId,
        },
        db()`SELECT "auth_logout_token_replays"."status", "auth_logout_token_replays"."target_user_id" AS "target"
FROM "auth_logout_token_replays"
WHERE "auth_logout_token_replays"."jti_hash" = ${jtiHash}`,
      ),
    );
    expect(row).toEqual({ status: 'completed', target: null });
    await expect(
      runSql(db()`INSERT INTO "auth_logout_token_replays" ("provider", "issuer", "jti_hash", "expires_at", "status")
VALUES (${'okta'}, ${'i'}, ${uniqueName('jti')}, ${1}, ${'bad'})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });
});

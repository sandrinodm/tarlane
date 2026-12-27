import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { applySchemaMigrations, db, seedUser, uniqueName } from '../../../test/test-utils.ts';
import { tokens } from './index.ts';

describe('tokens schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the tokens table', () => {
    expect(tokens.tableName).toBe('npm_tokens');
  });

  it('applies token defaults', async () => {
    const user = await seedUser();
    const id = uniqueName('defaults-token');
    await runSql(
      db()`INSERT INTO "npm_tokens" ${db().insert({
        id,
        name: 'Defaults token',
        tokenPrefix: `prefix-${id}`,
        tokenHash: `hash-${id}`,
        tokenMask: `mask-${id}`,
        ownerUserId: user.id,
      })}`,
    );

    const row = await runSql(
      Sql.first(
        {
          kind: tokens.fields.kind,
          ownerUserId: tokens.fields.ownerUserId,
          readonly: tokens.fields.readonly,
          canRead: tokens.fields.canRead,
          canPublish: tokens.fields.canPublish,
          bypass2fa: tokens.fields.bypass2fa,
          cidrWhitelistJson: tokens.fields.cidrWhitelistJson,
          createdAt: tokens.fields.createdAt,
          updatedAt: tokens.fields.updatedAt,
        },
        db()`SELECT "npm_tokens"."kind",
  "npm_tokens"."owner_user_id" AS "ownerUserId",
  "npm_tokens"."readonly",
  "npm_tokens"."can_read" AS "canRead",
  "npm_tokens"."can_publish" AS "canPublish",
  "npm_tokens"."bypass_2fa" AS "bypass2fa",
  "npm_tokens"."cidr_whitelist_json" AS "cidrWhitelistJson",
  "npm_tokens"."created_at" AS "createdAt",
  "npm_tokens"."updated_at" AS "updatedAt"
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${id}`,
      ),
    );
    expect(row).toMatchObject({
      kind: 'automation',
      ownerUserId: user.id,
      readonly: 0,
      canRead: 1,
      canPublish: 0,
      bypass2fa: 0,
      cidrWhitelistJson: '[]',
      createdAt: expect.any(Number),
      updatedAt: expect.any(Number),
    });
  });

  it('requires persistent tokens to have an owner user', async () => {
    const id = uniqueName('owner-required-token');
    await expect(
      runSql(
        db()`INSERT INTO "npm_tokens" ${db().insert({
          id,
          name: 'Missing owner token',
          tokenPrefix: `prefix-${id}`,
          tokenHash: `hash-${id}`,
          tokenMask: `mask-${id}`,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('can associate tokens with dashboard users and deletes the token when the user is deleted', async () => {
    const user = await seedUser();
    const id = uniqueName('owned-token');
    await runSql(
      db()`INSERT INTO "npm_tokens" ${db().insert({
        id,
        name: 'Owned token',
        tokenPrefix: `prefix-${id}`,
        tokenHash: `hash-${id}`,
        tokenMask: `mask-${id}`,
        ownerUserId: user.id,
      })}`,
    );

    await runSql(db()`DELETE FROM "users"
WHERE "users"."id" = ${user.id}`);

    const row = await runSql(
      Sql.first(
        { ownerUserId: tokens.fields.ownerUserId },
        db()`SELECT "npm_tokens"."owner_user_id" AS "ownerUserId"
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${id}`,
      ),
    );
    expect(row).toBeUndefined();
  });

  it('enforces unique token prefixes and hashes', async () => {
    const user = await seedUser();
    const id = uniqueName('unique-token');
    const tokenPrefix = `prefix-${id}`;
    const tokenHash = `hash-${id}`;
    await runSql(
      db()`INSERT INTO "npm_tokens" ${db().insert({
        id,
        name: 'Unique token',
        tokenPrefix,
        tokenHash,
        tokenMask: `mask-${id}`,
        ownerUserId: user.id,
      })}`,
    );

    await expect(
      runSql(
        db()`INSERT INTO "npm_tokens" ${db().insert({
          id: `${id}-same-prefix`,
          name: 'Duplicate prefix token',
          tokenPrefix,
          tokenHash: `hash-${id}-other`,
          tokenMask: `mask-${id}-other`,
          ownerUserId: user.id,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "npm_tokens" ${db().insert({
          id: `${id}-same-hash`,
          name: 'Duplicate hash token',
          tokenPrefix: `prefix-${id}-other`,
          tokenHash,
          tokenMask: `mask-${id}-another`,
          ownerUserId: user.id,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('rejects unsupported kinds, invalid boolean flags, invalid CIDR JSON, and strict type mismatches', async () => {
    const user = await seedUser();
    const base = uniqueName('bad-token');
    await expect(
      runSql(db()`INSERT INTO "npm_tokens" ("id", "name", "token_prefix", "token_hash", "token_mask", "owner_user_id", "kind")
VALUES (${`${base}-kind`}, ${'Bad kind token'}, ${`prefix-${base}-kind`}, ${`hash-${base}-kind`}, ${`mask-${base}-kind`}, ${user.id}, ${'personal'})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "npm_tokens" ${db().insert({
          id: `${base}-readonly`,
          name: 'Bad readonly token',
          tokenPrefix: `prefix-${base}-readonly`,
          tokenHash: `hash-${base}-readonly`,
          tokenMask: `mask-${base}-readonly`,
          ownerUserId: user.id,
          readonly: 2,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "npm_tokens" ${db().insert({
          id: `${base}-can-read`,
          name: 'Bad can read token',
          tokenPrefix: `prefix-${base}-can-read`,
          tokenHash: `hash-${base}-can-read`,
          tokenMask: `mask-${base}-can-read`,
          ownerUserId: user.id,
          canRead: 2,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "npm_tokens" ${db().insert({
          id: `${base}-can-publish`,
          name: 'Bad can publish token',
          tokenPrefix: `prefix-${base}-can-publish`,
          tokenHash: `hash-${base}-can-publish`,
          tokenMask: `mask-${base}-can-publish`,
          ownerUserId: user.id,
          canPublish: 2,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "npm_tokens" ${db().insert({
          id: `${base}-cidr`,
          name: 'Bad CIDR token',
          tokenPrefix: `prefix-${base}-cidr`,
          tokenHash: `hash-${base}-cidr`,
          tokenMask: `mask-${base}-cidr`,
          ownerUserId: user.id,
          cidrWhitelistJson: 'not-json',
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(db()`INSERT INTO "npm_tokens" ("id", "name", "token_prefix", "token_hash", "token_mask", "owner_user_id", "expires_at")
VALUES (${`${base}-expires`}, ${'Bad expires token'}, ${`prefix-${base}-expires`}, ${`hash-${base}-expires`}, ${`mask-${base}-expires`}, ${user.id}, ${'not-an-integer'})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });
});

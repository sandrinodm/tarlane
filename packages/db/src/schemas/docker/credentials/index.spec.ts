import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { applySchemaMigrations, db, seedUser, uniqueName } from '../../../test/test-utils.ts';
import { dockerCredentials } from './index.ts';

describe('docker credentials schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the docker credentials table', () => {
    expect(dockerCredentials.tableName).toBe('docker_credentials');
  });

  it('stores prefix, hash, mask, expiry, and revocation metadata', async () => {
    const user = await seedUser();
    const id = uniqueName('docker-credential');
    await runSql(
      db()`INSERT INTO "docker_credentials" ${db().insert({
        id,
        name: 'CI docker credential',
        tokenPrefix: `dck_${id.slice(0, 8)}`,
        tokenHash: `hash-${id}`,
        tokenMask: `dck_${id.slice(0, 4)}...${id.slice(-4)}`,
        ownerUserId: user.id,
        expiresAt: 1_800_000_000,
        revokedAt: 1_700_000_000,
      })}`,
    );

    const row = await runSql(
      Sql.first(
        {
          kind: dockerCredentials.fields.kind,
          tokenPrefix: dockerCredentials.fields.tokenPrefix,
          tokenHash: dockerCredentials.fields.tokenHash,
          tokenMask: dockerCredentials.fields.tokenMask,
          ownerUserId: dockerCredentials.fields.ownerUserId,
          cidrWhitelistJson: dockerCredentials.fields.cidrWhitelistJson,
          expiresAt: dockerCredentials.fields.expiresAt,
          revokedAt: dockerCredentials.fields.revokedAt,
        },
        db()`SELECT "docker_credentials"."kind",
  "docker_credentials"."token_prefix" AS "tokenPrefix",
  "docker_credentials"."token_hash" AS "tokenHash",
  "docker_credentials"."token_mask" AS "tokenMask",
  "docker_credentials"."owner_user_id" AS "ownerUserId",
  "docker_credentials"."cidr_whitelist_json" AS "cidrWhitelistJson",
  "docker_credentials"."expires_at" AS "expiresAt",
  "docker_credentials"."revoked_at" AS "revokedAt"
FROM "docker_credentials"
WHERE "docker_credentials"."id" = ${id}`,
      ),
    );
    expect(row).toMatchObject({
      kind: 'automation',
      tokenPrefix: `dck_${id.slice(0, 8)}`,
      tokenHash: `hash-${id}`,
      tokenMask: `dck_${id.slice(0, 4)}...${id.slice(-4)}`,
      ownerUserId: user.id,
      cidrWhitelistJson: '[]',
      expiresAt: 1_800_000_000,
      revokedAt: 1_700_000_000,
    });
  });

  it('requires owners for persistent credentials and cascades with the owner user', async () => {
    const user = await seedUser();
    const id = uniqueName('owned-docker-credential');
    await expect(
      runSql(
        db()`INSERT INTO "docker_credentials" ${db().insert({
          id: `${id}-missing-owner`,
          name: 'Missing owner',
          tokenPrefix: `prefix-${id}-missing`,
          tokenHash: `hash-${id}-missing`,
          tokenMask: `mask-${id}-missing`,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await runSql(
      db()`INSERT INTO "docker_credentials" ${db().insert({
        id,
        name: 'Owned credential',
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
        { id: dockerCredentials.fields.id },
        db()`SELECT "docker_credentials"."id"
FROM "docker_credentials"
WHERE "docker_credentials"."id" = ${id}`,
      ),
    );
    expect(row).toBeUndefined();
  });
});

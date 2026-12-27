import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { applySchemaMigrations, db, uniqueName } from '../../../test/test-utils.ts';
import { oidcReplayNonces } from './index.ts';

describe('OIDC replay nonces schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the oidc_replay_nonces table', () => {
    expect(oidcReplayNonces.tableName).toBe('npm_oidc_replay_nonces');
  });

  it('stores replay nonces with a creation timestamp default', async () => {
    const subjectHash = uniqueName('subject-hash');
    await runSql(
      db()`INSERT INTO "npm_oidc_replay_nonces" ${db().insert({
        provider: 'github',
        issuer: 'https://token.actions.githubusercontent.com',
        subjectHash,
        jtiHash: 'jti-hash',
        expiresAt: 1_900_000_000,
      })}`,
    );

    const row = await runSql(
      Sql.first(
        { createdAt: oidcReplayNonces.fields.createdAt },
        db()`SELECT "npm_oidc_replay_nonces"."created_at" AS "createdAt"
FROM "npm_oidc_replay_nonces"
WHERE "npm_oidc_replay_nonces"."subject_hash" = ${subjectHash}`,
      ),
    );
    expect(row?.createdAt).toEqual(expect.any(Number));
  });

  it('enforces replay uniqueness per provider issuer subject and JWT id hash', async () => {
    const values = {
      provider: 'github' as const,
      issuer: 'https://token.actions.githubusercontent.com',
      subjectHash: uniqueName('subject-hash'),
      jtiHash: 'jti-hash',
      expiresAt: 1_900_000_000,
    };
    await runSql(db()`INSERT INTO "npm_oidc_replay_nonces" ${db().insert(values)}`);

    await expect(
      runSql(db()`INSERT INTO "npm_oidc_replay_nonces" ${db().insert(values)}`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('allows the same JWT id hash for a different subject hash', async () => {
    const issuer = 'https://token.actions.githubusercontent.com';
    const jtiHash = uniqueName('jti-hash');
    await runSql(
      db()`INSERT INTO "npm_oidc_replay_nonces" ${db().insert({
        provider: 'github',
        issuer,
        subjectHash: uniqueName('subject-a'),
        jtiHash,
        expiresAt: 1_900_000_000,
      })}`,
    );
    await runSql(
      db()`INSERT INTO "npm_oidc_replay_nonces" ${db().insert({
        provider: 'github',
        issuer,
        subjectHash: uniqueName('subject-b'),
        jtiHash,
        expiresAt: 1_900_000_000,
      })}`,
    );

    const rows = await runSql(
      Sql.rows(
        { subjectHash: oidcReplayNonces.fields.subjectHash },
        db()`SELECT "npm_oidc_replay_nonces"."subject_hash" AS "subjectHash"
FROM "npm_oidc_replay_nonces"
WHERE (("npm_oidc_replay_nonces"."provider" = ${'github'}) AND ("npm_oidc_replay_nonces"."issuer" = ${issuer}) AND ("npm_oidc_replay_nonces"."jti_hash" = ${jtiHash}))`,
      ),
    );
    expect(rows).toHaveLength(2);
  });

  it('accepts every workload provider', async () => {
    const providers = ['github', 'gitlab', 'circleci', 'vercel'] as const;
    await Promise.all(
      providers.map((provider) =>
        expect(
          runSql(
            db()`INSERT INTO "npm_oidc_replay_nonces" ${db().insert({
              provider,
              issuer: 'https://oidc.vercel.com/acme',
              subjectHash: uniqueName('subject'),
              jtiHash: 'jti-hash',
              expiresAt: 1_900_000_000,
            })}`,
          ),
        ).resolves.toBeDefined(),
      ),
    );
  });

  it('rejects unsupported providers and strict type mismatches', async () => {
    await expect(
      runSql(db()`INSERT INTO "npm_oidc_replay_nonces" ("provider", "issuer", "subject_hash", "jti_hash", "expires_at")
VALUES (${'bitbucket'}, ${'issuer'}, ${uniqueName('subject')}, ${'jti-hash'}, ${1_900_000_000})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(db()`INSERT INTO "npm_oidc_replay_nonces" ("provider", "issuer", "subject_hash", "jti_hash", "expires_at")
VALUES (${'bitbucket'}, ${'https://oidc.circleci.com/org/123e4567-e89b-12d3-a456-426614174000'}, ${uniqueName('subject')}, ${'jti-hash'}, ${1_900_000_000})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(db()`INSERT INTO "npm_oidc_replay_nonces" ("provider", "issuer", "subject_hash", "jti_hash", "expires_at")
VALUES (${'github'}, ${'issuer'}, ${uniqueName('subject')}, ${'jti-hash'}, ${'not-an-integer'})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });
});

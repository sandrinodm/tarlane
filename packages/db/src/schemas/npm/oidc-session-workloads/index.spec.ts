import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import {
  applySchemaMigrations,
  db,
  seedToken,
  seedWorkload,
  uniqueName,
} from '../../../test/test-utils.ts';
import { oidcSessionWorkloads } from './index.ts';

/**
 * Expiry shared by every OIDC session token fixture.
 */
const SESSION_EXPIRES_AT = 1_900_000_000;

/**
 * Seeds an install session and returns its token id.
 */
async function seedSession() {
  const token = await seedToken({ kind: 'oidc_session', expiresAt: SESSION_EXPIRES_AT });
  await runSql(
    db()`INSERT INTO "npm_oidc_sessions" ${db().insert({
      tokenId: token.id,
      kind: 'install',
      provider: 'vercel',
      providerSubjectHash: uniqueName('subject-hash'),
      repository: 'acme/web',
      expiresAt: SESSION_EXPIRES_AT,
    })}`,
  );

  return token.id;
}

/**
 * Lists the workload ids linked to one session token.
 */
async function linkedWorkloads(tokenId: string) {
  const rows = await runSql(
    Sql.rows(
      { workloadId: oidcSessionWorkloads.fields.workloadId },
      db()`SELECT "npm_oidc_session_workloads"."workload_id" AS "workloadId"
FROM "npm_oidc_session_workloads"
WHERE "npm_oidc_session_workloads"."token_id" = ${tokenId}`,
    ),
  );
  return rows.map((row) => row.workloadId).toSorted((left, right) => left.localeCompare(right));
}

describe('OIDC session workloads schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the npm_oidc_session_workloads table', () => {
    expect(oidcSessionWorkloads.tableName).toBe('npm_oidc_session_workloads');
  });

  it('links one session to several workloads once each', async () => {
    const tokenId = await seedSession();
    const first = await seedWorkload();
    const second = await seedWorkload();
    await runSql(
      db().batch(
        [
          { tokenId, workloadId: first.id },
          { tokenId, workloadId: second.id },
        ].map((record) => db()`INSERT INTO "npm_oidc_session_workloads" ${db().insert(record)}`),
      ),
    );

    expect(await linkedWorkloads(tokenId)).toEqual(
      [first.id, second.id].toSorted((left, right) => left.localeCompare(right)),
    );
    await expect(
      runSql(
        db()`INSERT INTO "npm_oidc_session_workloads" ${db().insert({ tokenId, workloadId: first.id })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('requires an existing session and workload', async () => {
    const tokenId = await seedSession();
    const workload = await seedWorkload();
    const plainToken = await seedToken({ kind: 'oidc_session', expiresAt: SESSION_EXPIRES_AT });
    await expect(
      runSql(
        db()`INSERT INTO "npm_oidc_session_workloads" ${db().insert({ tokenId: plainToken.id, workloadId: workload.id })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await expect(
      runSql(
        db()`INSERT INTO "npm_oidc_session_workloads" ${db().insert({ tokenId, workloadId: 'wl_missing' })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('cascades with the workload, the session, and the token', async () => {
    const workload = await seedWorkload();
    const other = await seedWorkload();
    const tokenId = await seedSession();
    const sessionDeleted = await seedSession();
    const tokenDeleted = await seedSession();
    await runSql(
      db().batch(
        [
          { tokenId, workloadId: workload.id },
          { tokenId, workloadId: other.id },
          { tokenId: sessionDeleted, workloadId: other.id },
          { tokenId: tokenDeleted, workloadId: other.id },
        ].map((record) => db()`INSERT INTO "npm_oidc_session_workloads" ${db().insert(record)}`),
      ),
    );

    await runSql(db()`DELETE FROM "workloads"
WHERE "workloads"."id" = ${workload.id}`);
    expect(await linkedWorkloads(tokenId)).toEqual([other.id]);

    await runSql(db()`DELETE FROM "npm_oidc_sessions"
WHERE "npm_oidc_sessions"."token_id" = ${sessionDeleted}`);
    expect(await linkedWorkloads(sessionDeleted)).toEqual([]);

    await runSql(db()`DELETE FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${tokenDeleted}`);
    expect(await linkedWorkloads(tokenDeleted)).toEqual([]);
  });
});

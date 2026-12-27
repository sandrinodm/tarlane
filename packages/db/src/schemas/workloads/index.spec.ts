import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { generatePrefixedId } from '../../ids.ts';
import * as Sql from '../../sql.ts';
import { runSql } from '../../test/client.ts';
import {
  applySchemaMigrations,
  db,
  seedToken,
  seedUser,
  seedWorkload,
  uniqueName,
} from '../../test/test-utils.ts';
import {
  isWorkloadGuardViolation,
  workloadOrigins,
  workloadProviders,
  workloads,
} from './index.ts';

/**
 * Minimal valid workload values for constraint tests.
 */
function workloadValues(
  overrides: Partial<Record<keyof typeof workloads.Type, string | number | null>> = {},
) {
  return {
    id: generatePrefixedId('wl'),
    name: 'Release workflow',
    provider: 'github',
    claimsJson: JSON.stringify({ repository: `tarlane/${uniqueName('repo')}` }),
    subjectOwnerId: '1001',
    subjectId: uniqueName('repo-id'),
    audience: 'npm:registry.example.com',
    ...overrides,
  };
}

describe('workloads schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the workloads table and exposes provider and origin lists', () => {
    expect(workloads.tableName).toBe('workloads');
    expect(workloadProviders).toEqual(['github', 'gitlab', 'circleci', 'vercel']);
    expect(workloadOrigins).toEqual(['dashboard', 'npm_trust', 'migration']);
  });

  it('applies defaults', async () => {
    const values = workloadValues();
    await runSql(db()`INSERT INTO "workloads" ${db().insert(values)}`);

    const row = await runSql(
      Sql.readFirst(
        workloads,
        db()`SELECT *
FROM "workloads"
WHERE "workloads"."id" = ${values.id}`,
      ),
    );
    expect(row).toMatchObject({
      description: null,
      subjectOwnerLabel: null,
      subjectLabel: null,
      readTokenTtlSeconds: 1800,
      enabled: 1,
      origin: 'dashboard',
      createdByUserId: null,
      createdByTokenId: null,
      lastExchangedAt: null,
      createdAt: expect.any(Number),
      updatedAt: expect.any(Number),
    });
  });

  it('accepts every provider and origin', async () => {
    await Promise.all(
      workloadProviders.flatMap((provider) =>
        workloadOrigins.map((origin) =>
          expect(
            runSql(
              db()`INSERT INTO "workloads" ${db().insert(workloadValues({ provider, origin }))}`,
            ),
          ).resolves.toBeDefined(),
        ),
      ),
    );
  });

  it('rejects unsupported providers and origins', async () => {
    await expect(
      runSql(
        db()`INSERT INTO "workloads" ${db().insert(workloadValues({ provider: 'bitbucket' }))}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await expect(
      runSql(db()`INSERT INTO "workloads" ${db().insert(workloadValues({ origin: 'import' }))}`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('bounds the read token lifetime between five and sixty minutes', async () => {
    await runSql(
      db()`INSERT INTO "workloads" ${db().insert(workloadValues({ readTokenTtlSeconds: 300 }))}`,
    );
    await runSql(
      db()`INSERT INTO "workloads" ${db().insert(workloadValues({ readTokenTtlSeconds: 3600 }))}`,
    );
    await expect(
      runSql(
        db()`INSERT INTO "workloads" ${db().insert(workloadValues({ readTokenTtlSeconds: 299 }))}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await expect(
      runSql(
        db()`INSERT INTO "workloads" ${db().insert(workloadValues({ readTokenTtlSeconds: 3601 }))}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('requires claims to be a JSON object of at most 4000 characters', async () => {
    const invalidClaims = ['not-json', '[]', '"text"', JSON.stringify({ value: 'x'.repeat(4000) })];
    await Promise.all(
      invalidClaims.map((claimsJson) =>
        expect(
          runSql(db()`INSERT INTO "workloads" ${db().insert(workloadValues({ claimsJson }))}`),
        ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' })),
      ),
    );
  });

  it('validates names, descriptions, subject ids, audiences, and enabled flags', async () => {
    const invalid: Array<Partial<Record<keyof typeof workloads.Type, string | number | null>>> = [
      { name: '' },
      { name: '   ' },
      { name: 'x'.repeat(101) },
      { description: 'x'.repeat(501) },
      { subjectOwnerId: '' },
      { subjectOwnerId: 'x'.repeat(129) },
      { subjectId: '' },
      { subjectId: 'x'.repeat(129) },
      { audience: '' },
      { audience: 'x'.repeat(201) },
      { enabled: 2 },
    ];
    await Promise.all(
      invalid.map((overrides) =>
        expect(
          runSql(db()`INSERT INTO "workloads" ${db().insert(workloadValues(overrides))}`),
        ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' })),
      ),
    );

    await runSql(
      db()`INSERT INTO "workloads" ${db().insert(workloadValues({ name: 'x'.repeat(100), description: 'x'.repeat(500) }))}`,
    );
  });

  it('enforces one workload per provider, audience, subject ids, and claims', async () => {
    const values = workloadValues();
    await runSql(db()`INSERT INTO "workloads" ${db().insert(values)}`);

    await expect(
      runSql(
        db()`INSERT INTO "workloads" ${db().insert({ ...values, id: generatePrefixedId('wl'), name: 'Other name' })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await runSql(
      db()`INSERT INTO "workloads" ${db().insert({ ...values, id: generatePrefixedId('wl'), audience: 'npm:other.example.com' })}`,
    );
    await runSql(
      db()`INSERT INTO "workloads" ${db().insert({
        ...values,
        id: generatePrefixedId('wl'),
        claimsJson: '{"environment":"production"}',
      })}`,
    );
  });

  it('nulls the creating user and token when they are deleted', async () => {
    const user = await seedUser();
    const token = await seedToken();
    const workload = await seedWorkload({ createdByUserId: user.id, createdByTokenId: token.id });

    await runSql(db()`DELETE FROM "users"
WHERE "users"."id" = ${user.id}`);
    await runSql(db()`DELETE FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${token.id}`);

    const row = await runSql(
      Sql.first(
        {
          createdByUserId: workloads.fields.createdByUserId,
          createdByTokenId: workloads.fields.createdByTokenId,
        },
        db()`SELECT "workloads"."created_by_user_id" AS "createdByUserId", "workloads"."created_by_token_id" AS "createdByTokenId"
FROM "workloads"
WHERE "workloads"."id" = ${workload.id}`,
      ),
    );
    expect(row).toEqual({ createdByUserId: null, createdByTokenId: null });
  });

  it('recognizes a tripped guard and no other failure', async () => {
    const workload = await seedWorkload();
    const guard = await runSql(
      db()`UPDATE workloads SET auth_version = -1 WHERE id = ${workload.id}`,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(isWorkloadGuardViolation(guard)).toBe(true);
    expect(isWorkloadGuardViolation(new Error('batch failed', { cause: guard }))).toBe(true);
    expect(
      isWorkloadGuardViolation(
        new Error('CHECK constraint failed: workloads_auth_version_check_2'),
      ),
    ).toBe(false);
    expect(isWorkloadGuardViolation(new Error('mentions workloads_auth_version_check'))).toBe(
      false,
    );
  });
});

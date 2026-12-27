import { beforeAll, describe, expect, it } from 'vite-plus/test';

import * as Sql from '../../sql.ts';
import { runSql } from '../../test/client.ts';
import { applySchemaMigrations, db, uniqueName } from '../../test/test-utils.ts';
import { users } from './index.ts';

describe('users schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the users table', () => {
    expect(users.tableName).toBe('users');
  });

  it('stores dashboard users with timestamp defaults', async () => {
    const id = uniqueName('user');
    const email = `${id}@example.com`;
    await runSql(db()`INSERT INTO "users" ${db().insert({ id, email, role: 'member' })}`);

    const row = await runSql(
      Sql.first(
        {
          email: users.fields.email,
          createdAt: users.fields.createdAt,
          updatedAt: users.fields.updatedAt,
        },
        db()`SELECT "users"."email", "users"."created_at" AS "createdAt", "users"."updated_at" AS "updatedAt"
FROM "users"
WHERE "users"."id" = ${id}`,
      ),
    );
    expect(row).toMatchObject({
      email,
      createdAt: expect.any(Number),
      updatedAt: expect.any(Number),
    });
  });

  it('enforces unique emails', async () => {
    const id = uniqueName('user-unique');
    const email = `${id}@example.com`;
    await runSql(db()`INSERT INTO "users" ${db().insert({ id, email, role: 'member' })}`);

    await expect(
      runSql(db()`INSERT INTO "users" ${db().insert({ id: `${id}-copy`, email, role: 'member' })}`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('stores the stated role and accepts no other value', async () => {
    const id = uniqueName('user-role');
    const insert = (role: string) =>
      runSql(
        db()`INSERT INTO "users" ${db().insert({ id: `${id}-${role}`, email: `${id}-${role}@example.com`, role })}`,
      );
    await insert('member');
    await insert('admin');
    await expect(insert('owner')).rejects.toThrow(/CHECK constraint failed/);

    const rows = await runSql(
      Sql.rows(
        { role: users.fields.role },
        db()`SELECT role FROM users WHERE id IN ${db().in([`${id}-member`, `${id}-admin`])} ORDER BY role`,
      ),
    );
    expect(rows).toEqual([{ role: 'admin' }, { role: 'member' }]);
  });
});

import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { applySchemaMigrations, db, seedUser, uniqueName } from '../../../test/test-utils.ts';
import { hookCursor, hooks } from './index.ts';

/**
 * Inserts a hook row with valid defaults merged with test overrides.
 */
function insertHook(values: Partial<Record<keyof typeof hooks.Type, string | number | null>>) {
  return runSql(
    db()`INSERT INTO "npm_hooks" ${db().insert({
      id: uniqueName('hook'),
      type: 'package',
      name: 'pkg',
      endpoint: 'https://x.test',
      secret: 's',
      ...values,
    })}`,
  );
}

describe('hooks schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the hook tables and seeds the dispatch cursor', async () => {
    expect(hooks.tableName).toBe('npm_hooks');
    await expect(
      runSql(
        Sql.readRows(
          hookCursor,
          db()`SELECT *
FROM "npm_hook_cursor"`,
        ),
      ),
    ).resolves.toMatchObject([{ id: 'default' }]);
  });

  it('defaults a hook delivery position to zero', async () => {
    const id = uniqueName('hook');
    await runSql(
      db()`INSERT INTO "npm_hooks" ${db().insert({ id, type: 'scope', name: '@pos', endpoint: 'https://x.test', secret: 's' })}`,
    );

    await expect(
      runSql(
        Sql.readFirst(
          hooks,
          db()`SELECT *
FROM "npm_hooks"
WHERE "npm_hooks"."id" = ${id}`,
        ),
      ),
    ).resolves.toMatchObject({
      deliveredSeq: 0,
    });
  });

  it('rejects unsupported hook types and endpoints', async () => {
    await expect(insertHook({ type: 'owner' })).rejects.toThrow(
      expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }),
    );
    await expect(insertHook({ endpoint: 'ftp://x.test' })).rejects.toThrow(
      expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }),
    );
  });

  it('removes hooks with their owning user', async () => {
    const user = await seedUser();
    const id = uniqueName('hook');
    await runSql(
      db()`INSERT INTO "npm_hooks" ${db().insert({
        id,
        type: 'scope',
        name: '@acme',
        endpoint: 'https://x.test',
        secret: 's',
        ownerUserId: user.id,
      })}`,
    );
    await runSql(db()`DELETE FROM "users"
WHERE "users"."id" = ${user.id}`);

    await expect(
      runSql(
        Sql.readFirst(
          hooks,
          db()`SELECT *
FROM "npm_hooks"
WHERE "npm_hooks"."id" = ${id}`,
        ),
      ),
    ).resolves.toBeUndefined();
  });
});

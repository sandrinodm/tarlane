import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';

import type { Fragment } from './sql.ts';

import {
  and,
  assignments,
  chunk,
  D1_MAX_PARAMETERS,
  isNamedConstraintViolation,
  list,
  nonEmpty,
  or,
  rowsPerStatement,
  sql,
} from './sql.ts';
import { runSql } from './test/client.ts';
import { sqliteClient } from './test/sqlite.ts';

describe('isNamedConstraintViolation', () => {
  it('matches the named constraint anywhere in the cause chain and nothing else', () => {
    const d1 = new Error(
      'D1_ERROR: CHECK constraint failed: npm_revision_guard: SQLITE_CONSTRAINT',
    );
    expect(isNamedConstraintViolation(d1, 'npm_revision_guard')).toBe(true);
    expect(
      isNamedConstraintViolation(new Error('batch failed', { cause: d1 }), 'npm_revision_guard'),
    ).toBe(true);
    expect(
      isNamedConstraintViolation(
        new Error('CHECK constraint failed: npm_revision_guard'),
        'npm_revision_guard',
      ),
    ).toBe(true);
    expect(
      isNamedConstraintViolation(
        new Error('CHECK constraint failed: npm_revision_guard_v2'),
        'npm_revision_guard',
      ),
    ).toBe(false);
    expect(
      isNamedConstraintViolation(
        new Error('CHECK constraint failed: npm_packages_visibility_check'),
        'npm_revision_guard',
      ),
    ).toBe(false);
    expect(
      isNamedConstraintViolation(
        new Error('D1_ERROR: integer overflow: SQLITE_ERROR'),
        'npm_revision_guard',
      ),
    ).toBe(false);
    expect(
      isNamedConstraintViolation(
        new Error('mentions npm_revision_guard only'),
        'npm_revision_guard',
      ),
    ).toBe(false);
    expect(isNamedConstraintViolation(undefined, 'npm_revision_guard')).toBe(false);
  });
});

describe('condition and assignment builders', () => {
  const sqlite = new DatabaseSync(':memory:');
  const client = sqliteClient(sqlite);

  beforeAll(() => {
    sqlite.exec(`
      CREATE TABLE items (id INTEGER PRIMARY KEY, owner_id TEXT, note TEXT);
      INSERT INTO items VALUES (1, 'a', 'x'), (2, 'b', 'x'), (3, 'c', 'y');
    `);
  });

  afterAll(() => {
    sqlite.close();
  });

  /**
   * Ids of the rows a condition selects.
   */
  const select = async (condition: Fragment) => {
    const rows = await runSql(client`SELECT id FROM items WHERE ${condition} ORDER BY id`);
    return rows.map((row) => row.id);
  };

  it('denies every row when a disjunction has no alternatives', async () => {
    expect(await select(or())).toEqual([]);
    expect(await select(or(undefined, undefined))).toEqual([]);
  });

  it('matches any given alternative, also inside a conjunction', async () => {
    const either = or(sql`owner_id = ${'a'}`, undefined, sql`owner_id = ${'c'}`);
    expect(await select(either)).toEqual([1, 3]);
    expect(await select(and(sql`note = ${'y'}`, either))).toEqual([3]);
    expect(await select(and(sql`note = ${'x'}`, or()))).toEqual([]);
  });

  it('skips undefined filters in a conjunction and selects everything without any', async () => {
    expect(await select(and(sql`owner_id = ${'b'}`, undefined))).toEqual([2]);
    expect(await select(and())).toEqual([1, 2, 3]);
  });

  it('selects from a list of values, an empty list or a subquery', async () => {
    expect(await select(sql`id IN ${list([1, 3])}`)).toEqual([1, 3]);
    expect(await select(sql`id IN ${list([])}`)).toEqual([]);
    const statement = sql`SELECT id FROM items WHERE note = ${'x'}`;
    expect(await select(sql`id IN ${list({ statement })}`)).toEqual([1, 2]);
  });

  it('assigns values, null and SQL expressions, and skips undefined', async () => {
    await runSql(
      client`UPDATE items SET ${assignments({ ownerId: null, note: sql`note || ${'!'}`, id: undefined })} WHERE id = 2`,
    );
    expect(sqlite.prepare('SELECT * FROM items WHERE id = 2').get()).toEqual({
      id: 2,
      owner_id: null,
      note: 'x!',
    });
  });

  it('refuses an insert without rows', () => {
    expect(nonEmpty([1])).toEqual([1]);
    expect(() => nonEmpty([])).toThrow(RangeError);
  });
});

describe('D1 statement limits', () => {
  it('keeps the order and leaves ten bindings free by default', () => {
    const values = Array.from({ length: 181 }, (_, index) => index);
    const groups = chunk(values);
    expect(groups.map((group) => group.length)).toEqual([90, 90, 1]);
    expect(groups.flat()).toEqual(values);
    expect(chunk([])).toEqual([]);
    expect(chunk(values, D1_MAX_PARAMETERS).map((group) => group.length)).toEqual([100, 81]);
  });

  it('accounts for fixed bindings and every column in a row', () => {
    expect(rowsPerStatement(1, 99)).toBe(1);
    expect(rowsPerStatement(1, 4)).toBe(96);
    expect(rowsPerStatement(3, 1)).toBe(33);
    expect(rowsPerStatement(3, 2)).toBe(32);
    expect(rowsPerStatement(5)).toBe(20);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, 101])(
    'rejects invalid size %s',
    (size) => {
      expect(() => chunk([1], size)).toThrow(RangeError);
      expect(() => rowsPerStatement(size)).toThrow(RangeError);
    },
  );

  it.each([-1, 1.5, Number.NaN, 100, 101])(
    'rejects invalid reservations of %s parameters',
    (fixed) => {
      expect(() => rowsPerStatement(1, fixed)).toThrow(RangeError);
    },
  );
});

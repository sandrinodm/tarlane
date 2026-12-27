import { Schema } from 'effect';
import { describe, expect, it } from 'vite-plus/test';

import { columnName, propertyName } from '../sql.ts';
import { createMigratedSqliteDatabase } from '../test/test-utils.ts';
import * as schemas from './index.ts';
import { users } from './users/index.ts';

/**
 * Columns whose database default must not be relied on: inserts have to state a value. The `role`
 * default is `admin`, for users that existed before roles.
 */
const REQUIRED_DESPITE_DEFAULT: Readonly<Record<string, ReadonlyArray<string>>> = {
  users: ['role'],
};

describe('D1 row schemas', () => {
  it('matches all live tables, columns, nullability and defaults against the real migrations', () => {
    const db = createMigratedSqliteDatabase();
    try {
      const tables = new Set(
        db
          .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'")
          .all()
          .map((row) => String(row.name)),
      );
      // The workloads migration keeps the old records only for manual recovery.
      tables.delete('npm_trusted_publishers_archive');
      for (const row of Object.values(schemas)) {
        if (typeof row === 'string' || !('tableName' in row)) {
          continue;
        }

        expect(tables.delete(row.tableName)).toBe(true);
        const columns = db
          .prepare(
            'select name, dflt_value, type, pk, [notnull] as required from pragma_table_info(?)',
          )
          .all(row.tableName);
        expect(columns.map((c) => String(c.name)).toSorted()).toEqual(
          Object.keys(row.fields).map(columnName).toSorted(),
        );
        const nullable = Object.entries(row.fields)
          .filter(([, field]) => Schema.is(field)(null))
          .map(([key]) => columnName(key))
          .toSorted();
        expect({ table: row.tableName, nullable }).toEqual({
          table: row.tableName,
          nullable: columns
            .filter((c) => !c.required && !c.pk)
            .map((c) => String(c.name))
            .toSorted(),
        });
        expect(
          columns
            .filter(
              (c) =>
                c.dflt_value !== null ||
                (c.pk === 1 && c.type === 'INTEGER' && columns.filter((x) => x.pk).length === 1),
            )
            .map((c) => propertyName(String(c.name)))
            .toSorted(),
        ).toEqual([...row.defaults, ...(REQUIRED_DESPITE_DEFAULT[row.tableName] ?? [])].toSorted());
      }

      expect([...tables]).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('makes every table STRICT', () => {
    const db = createMigratedSqliteDatabase();
    try {
      expect(
        db
          .prepare(
            "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND strict = 0 AND name NOT GLOB 'sqlite_*'",
          )
          .all(),
      ).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('rejects invalid projected roles and non-integral timestamps', () => {
    const check = Schema.is(users);
    const user = {
      id: 'a',
      email: 'a@example.org',
      displayName: null,
      role: 'admin',
      createdAt: 1,
      updatedAt: 2,
    };
    expect(check(user)).toBe(true);
    expect(check({ ...user, role: 'root' })).toBe(false);
    expect(check({ ...user, createdAt: 0.5 })).toBe(false);
  });
});

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import { KNOWN_BREAKING_MIGRATIONS } from './breaking-migrations.ts';

const directory = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');

// These change existing tables in a way that earlier Worker code still works with.
const compatible = new Map([
  ['20261227120000_strict_npm_tables.sql', 'rebuilds two tables with the same columns'],
]);

/**
 * Whether a migration drops, renames or removes columns from a table that existed before it. Tables
 * that the migration creates itself, such as the copy in a rebuild, do not count.
 */
function changesExistingTables(sql: string) {
  const plain = sql.replaceAll(/--[^\n]*/gu, '').replaceAll(/["`[\]]/gu, '');
  const created = new Set(
    Array.from(
      plain.matchAll(/\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)/giu),
      ([, table = '']) => table,
    ),
  );
  const changed = plain.matchAll(
    /\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(\w+)|\bALTER\s+TABLE\s+(\w+)\s+(?:DROP|RENAME)\b/giu,
  );
  return Array.from(changed).some(([, dropped, altered]) => !created.has(dropped ?? altered ?? ''));
}

describe('breaking migrations', () => {
  const names = readdirSync(directory).toSorted();

  it('classifies every migration that changes an existing table', () => {
    const changing = names.filter((name) =>
      changesExistingTables(readFileSync(join(directory, name), 'utf8')),
    );
    expect(changing).not.toEqual([]);
    expect(
      changing.filter((name) => !KNOWN_BREAKING_MIGRATIONS.has(name) && !compatible.has(name)),
    ).toEqual([]);
  });

  it('lists only migrations that exist', () => {
    expect(
      [...KNOWN_BREAKING_MIGRATIONS, ...compatible.keys()].filter((name) => !names.includes(name)),
    ).toEqual([]);
  });

  it.each([
    ['DROP TABLE users;', true],
    ['drop table if exists "users";', true],
    ['ALTER TABLE users DROP COLUMN email;', true],
    ['ALTER TABLE users RENAME TO people;', true],
    ['ALTER TABLE users ADD COLUMN email TEXT;', false],
    ['CREATE TABLE scratch (id TEXT); DROP TABLE scratch;', false],
    ['-- DROP TABLE users;', false],
  ])('judges %s', (sql, expected) => {
    expect(changesExistingTables(sql)).toBe(expected);
  });
});

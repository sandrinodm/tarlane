import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { D1_MAX_PARAMETERS } from '../sql.ts';
import { makeSqliteD1Adapter } from './sqlite.ts';

describe('makeSqliteD1Adapter', () => {
  let sqlite: DatabaseSync;
  let binding: ReturnType<typeof makeSqliteD1Adapter>;

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    sqlite.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, note TEXT)');
    binding = makeSqliteD1Adapter(sqlite, () => {});
  });

  afterEach(() => {
    sqlite.close();
  });

  it('refuses a statement with more parameters than D1 allows, alone and in a batch', async () => {
    const select = (count: number) =>
      binding
        .prepare(`SELECT ${Array.from({ length: count }, () => '?').join(' + ')} AS total`)
        .bind(...Array.from({ length: count }, () => 1));
    expect((await select(D1_MAX_PARAMETERS).all()).results).toEqual([{ total: 100 }]);

    const tooMany = select(D1_MAX_PARAMETERS + 1);
    expect(() => tooMany.all()).toThrow(/too many SQL variables/);
    expect(() => tooMany.run()).toThrow(/too many SQL variables/);
    expect(() => tooMany.raw()).toThrow(/too many SQL variables/);
    await expect(binding.batch([tooMany])).rejects.toThrow(/too many SQL variables/);
  });

  it.each([1n, Number.NaN, Number.POSITIVE_INFINITY, undefined, {}])(
    'refuses to bind %s, which D1 does not store as given',
    (value) => {
      expect(() => binding.prepare('SELECT ?').bind(value)).toThrow(TypeError);
    },
  );

  it('reports the changes of writes and none for reads', async () => {
    const results = await binding.batch([
      binding.prepare("INSERT INTO items (note) VALUES ('a'), ('b')"),
      binding.prepare('SELECT * FROM items'),
      binding.prepare("UPDATE items SET note = 'c' WHERE id = 1 RETURNING id"),
      binding.prepare('DELETE FROM items WHERE id = 99'),
    ]);
    expect(results.map((result) => result.meta.changes)).toEqual([2, 0, 1, 0]);
  });
});

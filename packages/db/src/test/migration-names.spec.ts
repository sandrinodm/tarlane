import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

const directory = join(import.meta.dirname, '../migrations');

describe('migration files', () => {
  const names = readdirSync(directory);

  it('are regular files named with a timestamp and a lowercase description', () => {
    expect(names).not.toEqual([]);
    expect(
      names.filter(
        (name) =>
          !/^\d{14}_[a-z0-9_]+\.sql$/u.test(name) || !lstatSync(join(directory, name)).isFile(),
      ),
    ).toEqual([]);
  });

  it('have unique timestamps', () => {
    const timestamps = names.map((name) => name.slice(0, 14));
    expect(timestamps.filter((value, index) => timestamps.indexOf(value) !== index)).toEqual([]);
  });
});

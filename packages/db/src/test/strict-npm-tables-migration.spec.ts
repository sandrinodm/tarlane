import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';

/**
 * Migration that rebuilds the npm tables created without STRICT.
 */
const MIGRATION = '20261227120000_strict_npm_tables.sql';

/**
 * Opens a database with every migration older than the one under test, one hook with a pending
 * delivery and one signing key.
 */
function databaseBeforeMigration() {
  const directory = new URL('../migrations/', import.meta.url);
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(fileURLToPath(directory)).toSorted()) {
    if (file.endsWith('.sql') && file < MIGRATION) {
      db.exec(readFileSync(new URL(file, directory), 'utf8'));
    }
  }

  db.exec(`
    INSERT INTO npm_registry_signing_keys (key_id, public_key) VALUES ('SHA256:a', 'public');
    INSERT INTO npm_hooks (id, type, name, endpoint, secret)
    VALUES ('h1', 'package', 'p', 'https://x.test', 's');
    INSERT INTO npm_hook_deliveries (
      id, hook_id, change_seq, package_name, payload_key, signature, target_fingerprint, attempts,
      next_attempt_at, last_response_code, created_at
    )
    VALUES ('d1', 'h1', 7, 'p', 'hooks/d1', 'sig', 'fp', 2, 500, 503, 400);
  `);
  return {
    db,
    migrate: () => db.exec(readFileSync(new URL(MIGRATION, directory), 'utf8')),
  };
}

/**
 * Reads the names of the explicit indexes on the deliveries table.
 */
function deliveryIndexes(db: DatabaseSync) {
  return db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'npm_hook_deliveries' AND sql IS NOT NULL ORDER BY name",
    )
    .all();
}

describe('strict npm tables migration', () => {
  it('keeps every row and index', () => {
    const { db, migrate } = databaseBeforeMigration();
    const read = () => ({
      keys: db.prepare('SELECT * FROM npm_registry_signing_keys').all(),
      deliveries: db.prepare('SELECT * FROM npm_hook_deliveries').all(),
      hooks: db.prepare('SELECT id FROM npm_hooks').all(),
      indexes: deliveryIndexes(db),
    });
    const before = read();
    expect(before.deliveries).toHaveLength(1);
    expect(before.indexes).toHaveLength(3);

    migrate();

    expect(read()).toEqual(before);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    db.close();
  });

  it('enforces column types and still removes deliveries with their hook', () => {
    const { db, migrate } = databaseBeforeMigration();
    migrate();

    expect(() => db.exec("UPDATE npm_hook_deliveries SET attempts = 'many'")).toThrow(
      /cannot store TEXT value in INTEGER column/,
    );
    expect(() => db.exec("UPDATE npm_registry_signing_keys SET public_key = x'00'")).toThrow(
      /cannot store BLOB value in TEXT column/,
    );
    db.exec("DELETE FROM npm_hooks WHERE id = 'h1'");
    expect(db.prepare('SELECT count(*) AS total FROM npm_hook_deliveries').get()).toEqual({
      total: 0,
    });
    db.close();
  });
});

import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';
import { expect, it } from 'vite-plus/test';

/**
 * Migration that adds Okta and Auth0 to the user_identities provider list.
 */
const oidcMigration = '20261027100000_oidc_login_providers.sql';

/**
 * Applies every migration older than the OIDC providers migration to a fresh database.
 */
function databaseBeforeOidcMigration(): DatabaseSync {
  const directory = new URL('../migrations/', import.meta.url);
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(fileURLToPath(directory)).toSorted((left, right) =>
    left.localeCompare(right),
  )) {
    if (file.endsWith('.sql') && file < oidcMigration) {
      db.exec(readFileSync(new URL(file, directory), 'utf8'));
    }
  }

  return db;
}

it('preserves existing identities and accepts Okta and Auth0 after upgrading', () => {
  const db = databaseBeforeOidcMigration();
  try {
    db.exec(`
      INSERT INTO users (id, email) VALUES ('user-1', 'one@example.com'), ('user-2', 'two@example.com');
      INSERT INTO user_identities (id, user_id, provider, provider_subject, email, email_verified, provider_claims_json, created_at, updated_at)
      VALUES ('id-1', 'user-1', 'google', 'g-1', 'one@example.com', 1, '{"hd":"example.com"}', 100, 200),
             ('id-2', 'user-2', 'github', '42', 'two@example.com', 0, '{}', 300, 400);
    `);
    expect(() =>
      db.exec(
        "INSERT INTO user_identities (id, user_id, provider, provider_subject, email) VALUES ('x', 'user-1', 'okta', 's', 'one@example.com')",
      ),
    ).toThrow(/CHECK constraint failed/);
    const before = db.prepare('SELECT * FROM user_identities ORDER BY id').all();

    db.exec(readFileSync(new URL(`../migrations/${oidcMigration}`, import.meta.url), 'utf8'));

    expect(db.prepare('SELECT * FROM user_identities ORDER BY id').all()).toEqual(before);
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'user_identities' AND sql IS NOT NULL",
        )
        .all()
        .map((row) => String(row.name))
        .toSorted((left, right) => left.localeCompare(right)),
    ).toEqual(['idx_user_identities_email', 'idx_user_identities_user']);
    expect(
      db
        .prepare("SELECT count(*) AS count FROM sqlite_master WHERE name = 'user_identities_new'")
        .get(),
    ).toEqual({
      count: 0,
    });

    db.exec(`
      INSERT INTO user_identities (id, user_id, provider, provider_subject, email, email_verified)
      VALUES ('id-3', 'user-1', 'okta', '00u1', 'one@example.com', 1),
             ('id-4', 'user-1', 'auth0', 'auth0|1', 'one@example.com', 1);
    `);
    expect(() =>
      db.exec(
        "INSERT INTO user_identities (id, user_id, provider, provider_subject, email) VALUES ('dup', 'user-2', 'okta', '00u1', 'two@example.com')",
      ),
    ).toThrow(/UNIQUE constraint failed/);
    expect(() =>
      db.exec(
        "INSERT INTO user_identities (id, user_id, provider, provider_subject, email) VALUES ('bad', 'user-1', 'entra', 's', 'one@example.com')",
      ),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      db.exec(
        "INSERT INTO user_identities (id, user_id, provider, provider_subject, email) VALUES ('orphan', 'missing', 'okta', 'o', 'a@example.com')",
      ),
    ).toThrow(/FOREIGN KEY constraint failed/);

    db.exec("DELETE FROM users WHERE id = 'user-1'");
    expect(db.prepare('SELECT id FROM user_identities ORDER BY id').all()).toEqual([
      { id: 'id-2' },
    ]);
  } finally {
    db.close();
  }
});

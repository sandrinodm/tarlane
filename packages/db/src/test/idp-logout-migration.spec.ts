import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';
import { expect, it } from 'vite-plus/test';

/**
 * Migration that adds identity provider logout columns and the replay table.
 */
const logoutMigration = '20261027110000_idp_logout.sql';

/**
 * Applies every migration older than the logout migration to a fresh database.
 */
function databaseBeforeLogoutMigration(): DatabaseSync {
  const directory = new URL('../migrations/', import.meta.url);
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(fileURLToPath(directory)).toSorted((left, right) =>
    left.localeCompare(right),
  )) {
    if (file.endsWith('.sql') && file < logoutMigration) {
      db.exec(readFileSync(new URL(file, directory), 'utf8'));
    }
  }

  return db;
}

it('keeps existing sessions with null provider fields and adds the replay table', () => {
  const db = databaseBeforeLogoutMigration();
  try {
    db.exec(`
      INSERT INTO users (id, email) VALUES ('user-1', 'one@example.com');
      INSERT INTO user_sessions (id, user_id, session_id, created_at, last_seen_at, idle_expires_at, absolute_expires_at)
      VALUES ('ses-1', 'user-1', 'hash-1', 100, 100, 200, 300);
    `);
    const before = db.prepare('SELECT * FROM user_sessions').all();

    db.exec(readFileSync(new URL(`../migrations/${logoutMigration}`, import.meta.url), 'utf8'));

    expect(db.prepare('SELECT * FROM user_sessions').all()).toEqual([
      {
        ...before[0],
        login_provider: null,
        provider_subject: null,
        provider_session_id: null,
        auth_time: null,
      },
    ]);
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'user_sessions' AND sql IS NOT NULL",
        )
        .all()
        .map((row) => String(row.name))
        .toSorted((left, right) => left.localeCompare(right)),
    ).toEqual([
      'idx_user_sessions_absolute_expires',
      'idx_user_sessions_idle_expires',
      'idx_user_sessions_provider_session',
      'idx_user_sessions_provider_subject',
      'idx_user_sessions_user',
    ]);

    db.exec(`
      INSERT INTO user_sessions (id, user_id, session_id, idle_expires_at, absolute_expires_at, login_provider, provider_subject, provider_session_id, auth_time)
      VALUES ('ses-2', 'user-1', 'hash-2', 200, 300, 'okta', '00u1', NULL, 100);
    `);
    expect(() =>
      db.exec(
        "INSERT INTO user_sessions (id, user_id, session_id, idle_expires_at, absolute_expires_at, login_provider) VALUES ('ses-3', 'user-1', 'hash-3', 200, 300, 'entra')",
      ),
    ).toThrow(/CHECK constraint failed/);

    db.exec(
      "INSERT INTO auth_logout_token_replays (provider, issuer, jti_hash, expires_at) VALUES ('okta', 'i', 'h', 10)",
    );
    expect(() =>
      db.exec(
        "INSERT INTO auth_logout_token_replays (provider, issuer, jti_hash, expires_at) VALUES ('okta', 'i', 'h', 10)",
      ),
    ).toThrow(/UNIQUE constraint failed/);
    expect(() =>
      db.exec(
        "INSERT INTO auth_logout_token_replays (provider, issuer, jti_hash, expires_at) VALUES ('github', 'i', 'h', 10)",
      ),
    ).toThrow(/CHECK constraint failed/);
  } finally {
    db.close();
  }
});

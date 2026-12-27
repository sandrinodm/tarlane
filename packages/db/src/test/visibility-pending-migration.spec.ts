import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';

/**
 * Migration that marks staging placeholders whose visibility nobody chose.
 */
const MIGRATION = '20261227100000_npm_package_visibility_pending.sql';

/**
 * Creation time of the package fixtures.
 */
const CREATED_AT = 1000;

/**
 * Opens a database with every migration older than the one under test.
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

  return {
    db,
    migrate: () => db.exec(readFileSync(new URL(MIGRATION, directory), 'utf8')),
  };
}

/**
 * Inserts a package, optionally with a staged and a published version.
 */
function insertPackage(
  db: DatabaseSync,
  name: string,
  options: { visibility?: string; staged?: boolean; published?: boolean } = {},
) {
  db.prepare(
    'INSERT INTO npm_packages (name, normalized_name, visibility, created_at) VALUES (?, ?, ?, ?)',
  ).run(name, name, options.visibility ?? 'private', CREATED_AT);
  if (options.staged !== false) {
    db.prepare(
      `INSERT INTO npm_staged_versions
         (id, package_name, version, tag, access, shasum, document_r2_key, tarball_r2_key, actor_type, created_at)
       VALUES (?, ?, '2.0.0', 'latest', 'public', 'abc', ?, ?, 'user', ?)`,
    ).run(`stg-${name}`, name, `${name}/document`, `${name}/tarball`, CREATED_AT);
  }

  if (options.published === true) {
    const manifest = JSON.stringify({ name, version: '1.0.0' });
    db.prepare(
      `INSERT INTO npm_package_versions
         (package_name, version, status, manifest_json, manifest_summary_json, abbreviated_manifest_json)
       VALUES (?, '1.0.0', 'active', ?, ?, ?)`,
    ).run(name, manifest, manifest, manifest);
  }
}

/**
 * Inserts a package audit event.
 */
function insertAudit(db: DatabaseSync, name: string, eventType: string, createdAt: number) {
  db.prepare(
    `INSERT INTO audit_logs (id, event_type, artifact_kind, artifact_name, created_at)
     VALUES (?, ?, 'npm_package', ?, ?)`,
  ).run(`${name}:${eventType}`, eventType, name, createdAt);
}

/**
 * Reads the visibility columns of every package by name.
 */
function visibilityByName(db: DatabaseSync) {
  return Object.fromEntries(
    db
      .prepare('SELECT name, visibility, visibility_pending FROM npm_packages')
      .all()
      .map((row) => [String(row.name), [row.visibility, row.visibility_pending]] as const),
  );
}

describe('package visibility pending migration', () => {
  it('marks only placeholders whose visibility nobody chose', () => {
    const { db, migrate } = databaseBeforeMigration();
    insertPackage(db, 'untouched');
    insertPackage(db, 'recreated');
    insertAudit(db, 'recreated', 'npm.package.publish', CREATED_AT - 1);
    insertPackage(db, 'chosen-private');
    insertAudit(db, 'chosen-private', 'npm.package.visibility.changed', CREATED_AT + 1);
    insertPackage(db, 'chosen-public', { visibility: 'public' });
    insertPackage(db, 'versions-purged');
    insertAudit(db, 'versions-purged', 'npm.package.purge', CREATED_AT + 1);
    insertPackage(db, 'published', { published: true });
    insertPackage(db, 'without-stage', { staged: false });

    migrate();

    expect(visibilityByName(db)).toEqual({
      untouched: ['private', 1],
      recreated: ['private', 1],
      'chosen-private': ['private', 0],
      'chosen-public': ['public', 0],
      'versions-purged': ['private', 0],
      published: ['private', 0],
      'without-stage': ['private', 0],
    });
    db.close();
  });

  it('clears the flag on any visibility write, even to the same value', () => {
    const { db, migrate } = databaseBeforeMigration();
    insertPackage(db, 'same-value');
    insertPackage(db, 'other-change');
    migrate();

    db.exec(`
      UPDATE npm_packages SET visibility = 'private' WHERE name = 'same-value';
      UPDATE npm_packages SET publish_requires_tfa = 1 WHERE name = 'other-change';
    `);

    expect(visibilityByName(db)).toEqual({
      'same-value': ['private', 0],
      'other-change': ['private', 1],
    });
    db.close();
  });
});

import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { URL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import * as Sql from '../../sql.ts';
import { runSql } from '../../test/client.ts';
import { applySchemaMigrations, db, seedUser, uniqueName } from '../../test/test-utils.ts';
import { userIdentities } from './index.ts';

/**
 * Migration that allows one identity per user and provider and removes the duplicates.
 */
const uniqueProviderMigration = '20261111110000_user_identities_unique_per_provider.sql';

/**
 * Applies every migration older than the per-provider uniqueness migration to a fresh database.
 */
function databaseBeforeUniqueProviderMigration(): DatabaseSync {
  const migrationsUrl = new URL('../../migrations/', import.meta.url);
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(migrationsUrl)
    .filter((name) => name.endsWith('.sql') && name < uniqueProviderMigration)
    .toSorted((left, right) => left.localeCompare(right))) {
    sqlite.exec(readFileSync(new URL(file, migrationsUrl), 'utf8'));
  }

  return sqlite;
}

/**
 * Applies the per-provider uniqueness migration to a database.
 */
function applyUniqueProviderMigration(sqlite: DatabaseSync) {
  const migrationUrl = new URL(`../../migrations/${uniqueProviderMigration}`, import.meta.url);
  sqlite.exec(readFileSync(migrationUrl, 'utf8'));
}

describe('user identities schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the user_identities table', () => {
    expect(userIdentities.tableName).toBe('user_identities');
  });

  it('links provider identities to dashboard users', async () => {
    const user = await seedUser();
    const id = uniqueName('identity');
    const providerClaims = JSON.stringify({ hd: 'example.com' });
    await runSql(
      db()`INSERT INTO "user_identities" ${db().insert({
        id,
        userId: user.id,
        provider: 'google',
        providerSubject: 'google-subject-123',
        email: user.email,
        emailVerified: 1,
        providerClaims,
      })}`,
    );

    const row = await runSql(
      Sql.first(
        {
          provider: userIdentities.fields.provider,
          providerSubject: userIdentities.fields.providerSubject,
          email: userIdentities.fields.email,
          emailVerified: userIdentities.fields.emailVerified,
          providerClaims: userIdentities.fields.providerClaims,
        },
        db()`SELECT "user_identities"."provider",
  "user_identities"."provider_subject" AS "providerSubject",
  "user_identities"."email",
  "user_identities"."email_verified" AS "emailVerified",
  "user_identities"."provider_claims_json" AS "providerClaims"
FROM "user_identities"
WHERE "user_identities"."id" = ${id}`,
      ),
    );
    expect(row).toEqual({
      provider: 'google',
      providerSubject: 'google-subject-123',
      email: user.email,
      emailVerified: 1,
      providerClaims,
    });
  });

  it('defaults provider claims to an empty JSON object', async () => {
    const user = await seedUser();
    const id = uniqueName('identity-defaults');
    await runSql(
      db()`INSERT INTO "user_identities" ${db().insert({
        id,
        userId: user.id,
        provider: 'google',
        providerSubject: `${id}-subject`,
        email: user.email,
        emailVerified: 1,
      })}`,
    );

    const row = await runSql(
      Sql.first(
        { providerClaims: userIdentities.fields.providerClaims },
        db()`SELECT "user_identities"."provider_claims_json" AS "providerClaims"
FROM "user_identities"
WHERE "user_identities"."id" = ${id}`,
      ),
    );
    expect(row).toEqual({ providerClaims: '{}' });
  });

  it('enforces unique provider subjects and cascades on user delete', async () => {
    const user = await seedUser();
    const id = uniqueName('identity-cascade');
    await runSql(
      db()`INSERT INTO "user_identities" ${db().insert({
        id,
        userId: user.id,
        provider: 'github',
        providerSubject: '12345',
        email: user.email,
        emailVerified: 1,
      })}`,
    );

    await expect(
      runSql(
        db()`INSERT INTO "user_identities" ${db().insert({
          id: `${id}-duplicate`,
          userId: user.id,
          provider: 'github',
          providerSubject: '12345',
          email: user.email,
          emailVerified: 1,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await runSql(db()`DELETE FROM "users"
WHERE "users"."id" = ${user.id}`);

    const row = await runSql(
      Sql.readFirst(
        userIdentities,
        db()`SELECT *
FROM "user_identities"
WHERE "user_identities"."id" = ${id}`,
      ),
    );
    expect(row).toBeUndefined();
  });

  it('rejects invalid provider claims JSON and email verification flags', async () => {
    const user = await seedUser();
    const id = uniqueName('identity-bad-json');
    await expect(
      runSql(
        db()`INSERT INTO "user_identities" ${db().insert({
          id,
          userId: user.id,
          provider: 'google',
          providerSubject: `${id}-subject`,
          email: user.email,
          emailVerified: 1,
          providerClaims: 'not-json',
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(db()`INSERT INTO "user_identities" ("id", "user_id", "provider", "provider_subject", "email", "email_verified")
VALUES (${`${id}-verified`}, ${user.id}, ${'google'}, ${`${id}-verified-subject`}, ${user.email}, ${2})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('allows one identity per user and provider, whatever the subject', async () => {
    const user = await seedUser();
    const id = uniqueName('identity-pinned');
    const row = (suffix: string, provider: 'okta' | 'auth0', subject: string) => ({
      id: `${id}-${suffix}`,
      userId: user.id,
      provider,
      providerSubject: `${id}-${subject}`,
      email: user.email,
      emailVerified: 1,
    });
    await runSql(db()`INSERT INTO "user_identities" ${db().insert(row('a', 'okta', 'one'))}`);

    await expect(
      runSql(db()`INSERT INTO "user_identities" ${db().insert(row('b', 'okta', 'two'))}`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    await runSql(db()`INSERT INTO "user_identities" ${db().insert(row('c', 'auth0', 'two'))}`);
  });

  it('keeps the earliest identity per user and provider when the index migration meets duplicates', () => {
    const sqlite = databaseBeforeUniqueProviderMigration();
    sqlite.exec(`
      INSERT INTO users (id, email, role) VALUES ('u1', 'u1@example.com', 'member'), ('u2', 'u2@example.com', 'member');
      INSERT INTO user_sessions (id, user_id, session_id, created_at, idle_expires_at, absolute_expires_at)
        VALUES ('s1', 'u1', 'hash-s1', 1, 100, 200);
      INSERT INTO user_identities (id, user_id, provider, provider_subject, email, created_at, updated_at) VALUES
        ('idn_z', 'u1', 'okta', 'sub-z', 'u1@example.com', 10, 10),
        ('idn_a', 'u1', 'okta', 'sub-a', 'u1@example.com', 10, 10),
        ('idn_late', 'u1', 'okta', 'sub-late', 'u1@example.com', 11, 11),
        ('idn_old', 'u1', 'github', 'gh-1', 'u1@example.com', 20, 20),
        ('idn_old2', 'u1', 'github', 'gh-2', 'u1@example.com', 5, 5),
        ('idn_other', 'u2', 'okta', 'sub-o', 'u2@example.com', 30, 30);
    `);

    applyUniqueProviderMigration(sqlite);

    const remaining = sqlite.prepare('SELECT id FROM user_identities ORDER BY id').all();
    expect(remaining.map((row) => row.id)).toEqual(['idn_a', 'idn_old2', 'idn_other']);
    expect(sqlite.prepare('SELECT count(*) AS total FROM users').get()).toEqual({ total: 2 });
    expect(sqlite.prepare('SELECT count(*) AS total FROM user_sessions').get()).toEqual({
      total: 1,
    });
    expect(() =>
      sqlite.exec(
        "INSERT INTO user_identities (id, user_id, provider, provider_subject, email) VALUES ('x', 'u1', 'okta', 'sub-x', 'e')",
      ),
    ).toThrow(/UNIQUE constraint failed/);
    sqlite.close();
  });

  it('ends the sessions of the subjects the index migration removes, and only those', () => {
    const sqlite = databaseBeforeUniqueProviderMigration();
    sqlite.exec(`
      INSERT INTO users (id, email, role) VALUES ('u1', 'u1@example.com', 'member'), ('u2', 'u2@example.com', 'member');
      INSERT INTO user_identities (id, user_id, provider, provider_subject, email, created_at, updated_at) VALUES
        ('idn_z', 'u1', 'okta', 'sub-z', 'u1@example.com', 10, 10),
        ('idn_a', 'u1', 'okta', 'sub-a', 'u1@example.com', 10, 10),
        ('idn_gh', 'u1', 'github', 'gh-1', 'u1@example.com', 20, 20),
        ('idn_other', 'u2', 'okta', 'sub-o', 'u2@example.com', 30, 30);
      INSERT INTO user_sessions
        (id, user_id, session_id, created_at, idle_expires_at, absolute_expires_at, login_provider, provider_subject)
      VALUES
        ('s_removed', 'u1', 'hash-1', 1, 100, 200, 'okta', 'sub-z'),
        ('s_removed_2', 'u1', 'hash-2', 1, 100, 200, 'okta', 'sub-z'),
        ('s_kept', 'u1', 'hash-3', 1, 100, 200, 'okta', 'sub-a'),
        ('s_github', 'u1', 'hash-4', 1, 100, 200, 'github', 'gh-1'),
        ('s_same_subject_other_user', 'u2', 'hash-5', 1, 100, 200, 'okta', 'sub-z'),
        ('s_same_subject_other_provider', 'u1', 'hash-6', 1, 100, 200, 'auth0', 'sub-z'),
        ('s_legacy', 'u1', 'hash-7', 1, 100, 200, NULL, NULL);
    `);

    applyUniqueProviderMigration(sqlite);

    const identities = sqlite.prepare('SELECT id FROM user_identities ORDER BY id').all();
    expect(identities.map((row) => row.id)).toEqual(['idn_a', 'idn_gh', 'idn_other']);
    const sessions = sqlite.prepare('SELECT id FROM user_sessions ORDER BY id').all();
    expect(sessions.map((row) => row.id)).toEqual([
      's_github',
      's_kept',
      's_legacy',
      's_same_subject_other_provider',
      's_same_subject_other_user',
    ]);
    sqlite.close();
  });
});

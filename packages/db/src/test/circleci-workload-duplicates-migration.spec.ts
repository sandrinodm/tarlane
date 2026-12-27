import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';

/**
 * Migration that merges CircleCI workloads differing only in the order of their contexts.
 */
const MIGRATION = '20261227110000_circleci_workload_duplicates.sql';

/**
 * CircleCI organization id shared by the fixtures.
 */
const ORGANIZATION = '94b40e60-cfd5-486f-a04b-507abf27a83d';

/**
 * CircleCI project id shared by the fixtures.
 */
const PROJECT = 'ff4d0d0d-5033-48c5-81e6-7c14a4715837';

/**
 * Context ids in canonical order.
 */
const CONTEXTS = ['11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb'];

/**
 * Expiry shared by the token and its session.
 */
const SESSION_EXPIRES_AT = 1_900_000_000;

/**
 * Serializes CircleCI claims in the key order the application stores.
 */
function claims(contexts: ReadonlyArray<string> | undefined, repository = 'widget') {
  return JSON.stringify({
    'oidc.circleci.com/org-id': ORGANIZATION,
    'oidc.circleci.com/project-id': PROJECT,
    'oidc.circleci.com/pipeline-definition-id': 'c959a6e7-5b83-4bc1-b46f-37bf13513490',
    'oidc.circleci.com/context-ids': contexts,
    'oidc.circleci.com/vcs-origin': `github.com/acme/${repository}`,
  });
}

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
 * Inserts a CircleCI workload.
 */
function insertWorkload(
  db: DatabaseSync,
  id: string,
  claimsJson: string,
  options: {
    enabled?: number;
    origin?: string;
    createdAt?: number;
    ttl?: number;
    lastExchangedAt?: number;
    description?: string;
  } = {},
) {
  db.prepare(
    `INSERT INTO workloads (id, name, description, provider, claims_json, subject_owner_id, subject_id, audience,
       read_token_ttl_seconds, enabled, origin, last_exchanged_at, created_at, updated_at)
     VALUES (?, ?, ?, 'circleci', ?, ?, ?, 'npm:registry.example.com', ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    id,
    options.description ?? null,
    claimsJson,
    ORGANIZATION,
    PROJECT,
    options.ttl ?? 1800,
    options.enabled ?? 1,
    options.origin ?? 'migration',
    options.lastExchangedAt ?? null,
    options.createdAt ?? 1000,
    options.createdAt ?? 1000,
  );
}

/**
 * Inserts a package grant; without actions it is a read grant.
 */
function insertGrant(
  db: DatabaseSync,
  id: string,
  workloadId: string,
  packageName: string,
  [publish, stage, distTag]: [number, number, number] = [0, 0, 0],
) {
  db.prepare('INSERT OR IGNORE INTO npm_packages (name, normalized_name) VALUES (?, ?)').run(
    packageName,
    packageName,
  );
  db.prepare(
    `INSERT INTO npm_workload_grants
       (id, workload_id, package_name, permission, allow_publish, allow_stage, allow_dist_tag)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    workloadId,
    packageName,
    publish + stage + distTag > 0 ? 'publish' : 'read',
    publish,
    stage,
    distTag,
  );
}

/**
 * Lists grants as `[id, workload, package, permission, publish, stage, dist-tag]`.
 */
function grants(db: DatabaseSync) {
  return db
    .prepare(
      `SELECT id, workload_id, package_name, permission, allow_publish, allow_stage, allow_dist_tag
       FROM npm_workload_grants ORDER BY id`,
    )
    .all()
    .map((row) => Object.values(row));
}

/**
 * Lists workloads as `[id, enabled, claims]`.
 */
function identities(db: DatabaseSync) {
  return db
    .prepare('SELECT id, enabled, claims_json FROM workloads ORDER BY id')
    .all()
    .map((row) => Object.values(row));
}

describe('CircleCI workload duplicates migration', () => {
  it('merges enabled duplicates with their grants, sessions and limits', () => {
    const { db, migrate } = databaseBeforeMigration();
    insertWorkload(db, 'wl_a', claims(CONTEXTS), {
      createdAt: 900,
      ttl: 600,
      lastExchangedAt: 5000,
      description: 'release jobs',
    });
    insertWorkload(db, 'wl_b', claims(CONTEXTS.toReversed()), {
      origin: 'dashboard',
      createdAt: 1000,
      lastExchangedAt: 4000,
    });
    insertGrant(db, 'grant-a-only', 'wl_a', 'pkg-a', [1, 0, 0]);
    insertGrant(db, 'grant-a-shared', 'wl_a', 'pkg-shared', [0, 1, 0]);
    insertGrant(db, 'grant-b-shared', 'wl_b', 'pkg-shared', [1, 0, 1]);
    insertGrant(db, 'grant-a-mixed', 'wl_a', 'pkg-mixed', [1, 1, 0]);
    insertGrant(db, 'grant-b-mixed', 'wl_b', 'pkg-mixed');
    insertGrant(db, 'grant-b-only', 'wl_b', 'pkg-b');
    db.prepare(
      `INSERT INTO npm_tokens (id, name, token_prefix, token_hash, token_mask, kind, expires_at)
       VALUES ('session', 'session', 'p', 'h', 'm', 'oidc_session', ?)`,
    ).run(SESSION_EXPIRES_AT);
    db.prepare(
      `INSERT INTO npm_oidc_sessions (token_id, kind, provider, provider_subject_hash, repository, expires_at)
       VALUES ('session', 'publish', 'circleci', 'subject', 'acme/widget', ?)`,
    ).run(SESSION_EXPIRES_AT);
    db.exec(
      "INSERT INTO npm_oidc_session_workloads (token_id, workload_id) VALUES ('session', 'wl_a')",
    );

    migrate();

    expect(
      db
        .prepare(
          `SELECT id, claims_json, description, read_token_ttl_seconds, origin, created_at, last_exchanged_at
           FROM workloads`,
        )
        .all(),
    ).toEqual([
      {
        id: 'wl_b',
        claims_json: claims(CONTEXTS),
        description: 'release jobs',
        read_token_ttl_seconds: 600,
        origin: 'dashboard',
        created_at: 900,
        last_exchanged_at: 5000,
      },
    ]);
    expect(grants(db)).toEqual([
      ['grant-a-mixed', 'wl_b', 'pkg-mixed', 'publish', 1, 1, 0],
      ['grant-a-only', 'wl_b', 'pkg-a', 'publish', 1, 0, 0],
      ['grant-b-only', 'wl_b', 'pkg-b', 'read', 0, 0, 0],
      ['grant-b-shared', 'wl_b', 'pkg-shared', 'publish', 1, 1, 1],
    ]);
    expect(
      db.prepare('SELECT token_id, workload_id FROM npm_oidc_session_workloads').all(),
    ).toMatchObject([{ token_id: 'session', workload_id: 'wl_b' }]);
    expect(
      db
        .prepare(
          `SELECT target_id, json_extract(payload_json, '$.reason') AS reason,
             json_extract(payload_json, '$.mergedIntoWorkloadId') AS merged_into
           FROM audit_logs WHERE event_type = 'workload.delete'`,
        )
        .all(),
    ).toEqual([{ target_id: 'wl_a', reason: 'duplicate_merged', merged_into: 'wl_b' }]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'workload%merges'").all(),
    ).toEqual([]);
    db.close();
  });

  it('never merges disabled workloads or activates their grants', () => {
    const { db, migrate } = databaseBeforeMigration();
    insertWorkload(db, 'wl_disabled_a', claims(CONTEXTS.toReversed()), { enabled: 0 });
    insertWorkload(db, 'wl_disabled_b', claims([...CONTEXTS, CONTEXTS[0] ?? '']), { enabled: 0 });
    insertWorkload(db, 'wl_enabled', claims([...CONTEXTS.toReversed(), CONTEXTS[1] ?? '']), {
      createdAt: 2000,
    });
    insertGrant(db, 'grant-disabled-a', 'wl_disabled_a', 'pkg-a', [1, 0, 0]);
    insertGrant(db, 'grant-disabled-b', 'wl_disabled_b', 'pkg-a');
    insertGrant(db, 'grant-enabled', 'wl_enabled', 'pkg-b');

    migrate();

    // Only one row per identity can hold the canonical claims: the enabled one.
    expect(identities(db)).toEqual([
      ['wl_disabled_a', 0, claims(CONTEXTS.toReversed())],
      ['wl_disabled_b', 0, claims([...CONTEXTS, CONTEXTS[0] ?? ''])],
      ['wl_enabled', 1, claims(CONTEXTS)],
    ]);
    expect(grants(db)).toEqual([
      ['grant-disabled-a', 'wl_disabled_a', 'pkg-a', 'publish', 1, 0, 0],
      ['grant-disabled-b', 'wl_disabled_b', 'pkg-a', 'read', 0, 0, 0],
      ['grant-enabled', 'wl_enabled', 'pkg-b', 'read', 0, 0, 0],
    ]);
    db.close();
  });

  it('keeps an enabled workload unchanged when a disabled one holds the canonical claims', () => {
    const { db, migrate } = databaseBeforeMigration();
    insertWorkload(db, 'wl_disabled', claims(CONTEXTS), { enabled: 0 });
    insertWorkload(db, 'wl_enabled', claims(CONTEXTS.toReversed()));
    const before = identities(db);

    migrate();

    expect(identities(db)).toEqual(before);
    db.close();
  });

  it('leaves different identities, missing contexts and malformed contexts alone', () => {
    const { db, migrate } = databaseBeforeMigration();
    insertWorkload(db, 'wl_other', claims(CONTEXTS, 'other'));
    insertWorkload(db, 'wl_plain', claims(undefined));
    insertWorkload(db, 'wl_subset', claims(CONTEXTS.slice(0, 1)));
    insertWorkload(db, 'wl_malformed', '{"oidc.circleci.com/context-ids":[1,"b","a"]}');
    insertWorkload(db, 'wl_text', '{"oidc.circleci.com/context-ids":"a"}');
    insertWorkload(db, 'wl_widget', claims(CONTEXTS));
    const before = identities(db);

    migrate();

    expect(identities(db)).toEqual(before);
    db.close();
  });

  it('does not merge a group past the grant limit of one workload', () => {
    const { db, migrate } = databaseBeforeMigration();
    insertWorkload(db, 'wl_a', claims(CONTEXTS));
    insertWorkload(db, 'wl_b', claims(CONTEXTS.toReversed()));
    for (let index = 0; index < 101; index += 1) {
      insertGrant(db, `grant-a-${index}`, 'wl_a', `pkg-a-${index}`);
      insertGrant(db, `grant-b-${index}`, 'wl_b', `pkg-b-${index}`);
    }

    const before = grants(db);

    migrate();

    expect(grants(db)).toEqual(before);
    expect(identities(db)).toEqual([
      ['wl_a', 1, claims(CONTEXTS)],
      ['wl_b', 1, claims(CONTEXTS.toReversed())],
    ]);
    db.close();
  });
});

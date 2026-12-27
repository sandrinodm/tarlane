import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';
import { expect, it } from 'vite-plus/test';

/**
 * Migration that rebuilds the descriptor table and adds the cleanup state.
 */
const migration = '20261111100000_docker_review_fixes.sql';

/**
 * Applies every migration older than the one under test to a fresh database.
 */
function databaseBeforeMigration(): DatabaseSync {
  const directory = new URL('../migrations/', import.meta.url);
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(fileURLToPath(directory)).toSorted((left, right) =>
    left.localeCompare(right),
  )) {
    if (file.endsWith('.sql') && file < migration) {
      db.exec(readFileSync(new URL(file, directory), 'utf8'));
    }
  }

  return db;
}

const digest = (char: string) => `sha256:${char.repeat(64)}`;

it('keeps every descriptor row and lets a config and a layer share a digest', () => {
  const db = databaseBeforeMigration();
  try {
    db.exec(`
      INSERT INTO docker_repositories (name, normalized_name) VALUES ('team/a', 'team/a');
      INSERT INTO docker_manifests (repository_name, digest, media_type, size, manifest_json, r2_key)
      VALUES ('team/a', '${digest('1')}', 'application/vnd.oci.image.manifest.v1+json', 10, '{}', 'k1');
      INSERT INTO docker_manifest_descriptors (repository_name, manifest_digest, target_kind, target_digest, purpose, position, size)
      VALUES
        ('team/a', '${digest('1')}', 'blob', '${digest('2')}', 'config', 0, 2),
        ('team/a', '${digest('1')}', 'blob', '${digest('3')}', 'layer', 0, 3),
        ('team/a', '${digest('1')}', 'blob', '${digest('4')}', 'layer', 1, 4);
      INSERT INTO docker_uploads (id, repository_name, r2_key, expires_at) VALUES ('u1', 'team/a', 'up1', 100);
    `);
    const before = db
      .prepare('SELECT * FROM docker_manifest_descriptors ORDER BY purpose, position')
      .all();

    db.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), 'utf8'));

    expect(
      db.prepare('SELECT * FROM docker_manifest_descriptors ORDER BY purpose, position').all(),
    ).toEqual(before);
    // The OCI minimal artifact: config and first layer are the same blob at
    // position 0. The old key (repository, manifest, target_kind, target_digest,
    // position) rejects this pair; the rebuilt one accepts it.
    db.exec(`
      INSERT INTO docker_manifests (repository_name, digest, media_type, size, manifest_json, r2_key)
      VALUES ('team/a', '${digest('7')}', 'application/vnd.oci.image.manifest.v1+json', 10, '{}', 'k7');
      INSERT INTO docker_manifest_descriptors (repository_name, manifest_digest, target_kind, target_digest, purpose, position)
      VALUES
        ('team/a', '${digest('7')}', 'blob', '${digest('5')}', 'config', 0),
        ('team/a', '${digest('7')}', 'blob', '${digest('5')}', 'layer', 0);
    `);
    expect(() =>
      db.exec(`
        INSERT INTO docker_manifest_descriptors (repository_name, manifest_digest, target_kind, target_digest, purpose, position)
        VALUES ('team/a', '${digest('1')}', 'blob', '${digest('6')}', 'layer', 0)
      `),
    ).toThrow(/UNIQUE constraint failed/);
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'docker_manifest_descriptors' AND sql IS NOT NULL",
        )
        .all()
        .map((row) => String(row.name))
        .toSorted((left, right) => left.localeCompare(right)),
    ).toEqual([
      'idx_docker_manifest_descriptors_config',
      'idx_docker_manifest_descriptors_purpose',
      'idx_docker_manifest_descriptors_subject',
      'idx_docker_manifest_descriptors_target',
    ]);
    expect(db.prepare("SELECT cleanup_pending FROM docker_uploads WHERE id = 'u1'").get()).toEqual({
      cleanup_pending: 0,
    });
    db.exec("INSERT INTO docker_object_deletions (object_key) VALUES ('a')");
    // The manifest cascade still reaches the rebuilt table.
    db.exec("DELETE FROM docker_manifests WHERE repository_name = 'team/a'");
    expect(db.prepare('SELECT COUNT(*) AS count FROM docker_manifest_descriptors').get()).toEqual({
      count: 0,
    });
    // Deleted rows queued the objects they referenced.
    expect(
      db.prepare('SELECT object_key FROM docker_object_deletions ORDER BY object_key').all(),
    ).toEqual([{ object_key: 'a' }, { object_key: 'k1' }, { object_key: 'k7' }]);
  } finally {
    db.close();
  }
});

it('queues the object of every replaced or deleted manifest and blob row, with a fresh timestamp', () => {
  const db = databaseBeforeMigration();
  try {
    db.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), 'utf8'));
    db.exec(`
      INSERT INTO docker_repositories (name, normalized_name) VALUES ('team/q', 'team/q');
      INSERT INTO docker_manifests (repository_name, digest, media_type, size, manifest_json, r2_key)
      VALUES ('team/q', '${digest('1')}', 'application/vnd.oci.image.manifest.v1+json', 10, '{}', 'm-old');
      INSERT INTO docker_blobs (digest, size, r2_key) VALUES ('${digest('2')}', 1, 'b-old');
      INSERT INTO docker_object_deletions (object_key, created_at) VALUES ('m-old', 5);
    `);
    const queued = () =>
      db
        .prepare(
          'SELECT object_key, created_at > 1000 AS fresh FROM docker_object_deletions ORDER BY object_key',
        )
        .all();

    // A re-push moves the row to a new key: the old one is queued again with a new timestamp.
    db.exec(`
      INSERT INTO docker_manifests (repository_name, digest, media_type, size, manifest_json, r2_key)
      VALUES ('team/q', '${digest('1')}', 'application/vnd.oci.image.manifest.v1+json', 10, '{}', 'm-new')
      ON CONFLICT (repository_name, digest) DO UPDATE SET r2_key = excluded.r2_key
    `);
    // Updates that keep the key queue nothing.
    db.exec("UPDATE docker_manifests SET last_pulled_at = 1 WHERE r2_key = 'm-new'");
    db.exec("UPDATE docker_blobs SET r2_key = 'b-new' WHERE r2_key = 'b-old'");
    expect(queued()).toEqual([
      { object_key: 'b-old', fresh: 1 },
      { object_key: 'm-old', fresh: 1 },
    ]);

    db.exec('DELETE FROM docker_manifests');
    db.exec('DELETE FROM docker_blobs');
    expect(queued().map((row) => row.object_key)).toEqual(['b-new', 'b-old', 'm-new', 'm-old']);
  } finally {
    db.close();
  }
});

it('rejects every publication guard row with the named constraint', () => {
  const db = databaseBeforeMigration();
  try {
    db.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), 'utf8'));

    db.exec("INSERT INTO docker_publication_guards (reference) SELECT 'blobs' WHERE 0");
    expect(() =>
      db.exec("INSERT INTO docker_publication_guards (reference) SELECT 'blobs' WHERE 1"),
    ).toThrow(/CHECK constraint failed: docker_manifest_references_present/);
    expect(db.prepare('SELECT COUNT(*) AS count FROM docker_publication_guards').get()).toEqual({
      count: 0,
    });
  } finally {
    db.close();
  }
});

it('queues recorded temporary keys of every terminal status while preserving active uploads', () => {
  const db = databaseBeforeMigration();
  try {
    db.exec(
      "INSERT INTO docker_repositories (name, normalized_name) VALUES ('team/legacy', 'team/legacy')",
    );
    for (const status of ['committed', 'cancelled', 'failed', 'started', 'receiving']) {
      db.prepare(`
        INSERT INTO docker_uploads (id, repository_name, status, r2_key, r2_chunks_json, expires_at)
        VALUES (?, 'team/legacy', ?, ?, ?, 4102444800)
      `).run(
        status,
        status,
        `docker/uploads/${status}`,
        JSON.stringify([
          { key: `docker/uploads/${status}.chunks/1-0`, offset: 0, size: 1 },
          { key: `docker/uploads/legacy-${status}`, offset: 1, size: 1 },
          { key: 'docker/uploads/shared-active', offset: 2, size: 1 },
          // The bucket is shared with npm: never queued, though only terminal sessions record it.
          ...(status === 'started' || status === 'receiving'
            ? []
            : [{ key: 'packages/x.tgz', offset: 3, size: 1 }]),
        ]),
      );
    }

    // Legacy multipart sessions: no chunk list, the upload completed (or was
    // left incomplete) at the session key itself.
    db.exec(`
      INSERT INTO docker_uploads (id, repository_name, status, r2_key, r2_multipart_upload_id, r2_parts_json, expires_at)
      VALUES
        ('multipart-committed', 'team/legacy', 'committed', 'docker/uploads/multipart-committed', 'mp-1', '[{"partNumber":1,"etag":"e"}]', 4102444800),
        ('multipart-cancelled', 'team/legacy', 'cancelled', 'docker/uploads/multipart-cancelled', 'mp-2', '[]', 4102444800),
        ('multipart-parts', 'team/legacy', 'cancelled', 'docker/uploads/multipart-parts', NULL, '[{"partNumber":1,"etag":"e"}]', 4102444800),
        ('multipart-active', 'team/legacy', 'receiving', 'docker/uploads/multipart-active', 'mp-3', '[]', 4102444800);
    `);
    // Control: a terminal session that recorded nothing and never used multipart wrote no object.
    db.exec(`
      INSERT INTO docker_uploads (id, repository_name, status, r2_key, expires_at)
      VALUES ('empty', 'team/legacy', 'committed', 'empty', 4102444800);
    `);

    db.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), 'utf8'));

    expect(
      db
        .prepare('SELECT object_key, writer_done FROM docker_object_deletions ORDER BY object_key')
        .all(),
    ).toEqual(
      [
        'docker/uploads/cancelled',
        'docker/uploads/cancelled.chunks/1-0',
        'docker/uploads/committed',
        'docker/uploads/committed.chunks/1-0',
        'docker/uploads/failed',
        'docker/uploads/failed.chunks/1-0',
        'docker/uploads/legacy-cancelled',
        'docker/uploads/legacy-committed',
        'docker/uploads/legacy-failed',
        'docker/uploads/multipart-cancelled',
        'docker/uploads/multipart-committed',
        'docker/uploads/multipart-parts',
      ].map((object_key) => ({ object_key, writer_done: 1 })),
    );
    // Sessions terminal at migration time leave generation zero (their cleanup
    // is registered); active ones stay on it. No flag changes.
    const statuses = {
      cancelled: 'cancelled',
      committed: 'committed',
      empty: 'committed',
      failed: 'failed',
      'multipart-active': 'receiving',
      'multipart-cancelled': 'cancelled',
      'multipart-committed': 'committed',
      'multipart-parts': 'cancelled',
      receiving: 'receiving',
      started: 'started',
    };
    expect(
      db
        .prepare(
          'SELECT id, status, cleanup_pending, cleanup_generation FROM docker_uploads ORDER BY id',
        )
        .all(),
    ).toEqual(
      Object.entries(statuses).map(([id, status]) => ({
        id,
        status,
        cleanup_pending: 0,
        cleanup_generation: status === 'started' || status === 'receiving' ? 0 : 1,
      })),
    );
    // The deploy-window catch-up index starts empty; a session ended later by
    // code from before the migration (no generation bump) enters it.
    const unregistered = () =>
      db
        .prepare(
          "SELECT id FROM docker_uploads INDEXED BY idx_docker_uploads_unregistered_end WHERE cleanup_generation = 0 AND status IN ('committed', 'cancelled', 'failed')",
        )
        .all()
        .map((row) => row.id);
    expect(unregistered()).toEqual([]);
    db.exec("UPDATE docker_uploads SET status = 'committed' WHERE id = 'receiving'");
    expect(unregistered()).toEqual(['receiving']);
    expect(
      db
        .prepare(
          'SELECT id FROM docker_uploads INDEXED BY idx_docker_uploads_multipart WHERE r2_multipart_upload_id IS NOT NULL ORDER BY id',
        )
        .all()
        .map((row) => row.id),
    ).toEqual(['multipart-active', 'multipart-cancelled', 'multipart-committed']);
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    db.close();
  }
});

it('paces the backfilled keys at 2,500 per hour from the migration on', () => {
  const db = databaseBeforeMigration();
  try {
    db.exec(
      "INSERT INTO docker_repositories (name, normalized_name) VALUES ('team/pace', 'team/pace')",
    );
    db.prepare(`
      WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 5999)
      INSERT INTO docker_uploads (id, repository_name, status, r2_key, r2_chunks_json, expires_at)
      SELECT 'pace', 'team/pace', 'cancelled', 'docker/uploads/pace',
        json_group_array(json_object('key', printf('docker/uploads/pace.chunks/%05d', i), 'offset', i, 'size', 1)), 1
      FROM n
    `).run();
    const before = Number(db.prepare('SELECT unixepoch() AS now').get()?.now);

    db.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), 'utf8'));

    const after = Number(db.prepare('SELECT unixepoch() AS now').get()?.now);
    const hours = db
      .prepare(
        'SELECT created_at, COUNT(*) AS count, MIN(object_key) AS first FROM docker_object_deletions GROUP BY created_at ORDER BY created_at',
      )
      .all();
    expect(hours.map((hour) => [Number(hour.count), String(hour.first)])).toEqual([
      [2500, 'docker/uploads/pace'],
      [2500, 'docker/uploads/pace.chunks/02499'],
      [1001, 'docker/uploads/pace.chunks/04999'],
    ]);
    const start = Number(hours[0]?.created_at ?? 0);
    expect(start).toBeGreaterThanOrEqual(before);
    expect(start).toBeLessThanOrEqual(after);
    expect(hours.map((hour) => Number(hour.created_at) - start)).toEqual([0, 3600, 7200]);
  } finally {
    db.close();
  }
});

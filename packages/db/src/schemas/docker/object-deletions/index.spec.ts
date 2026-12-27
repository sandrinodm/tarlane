import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { URL } from 'node:url';
import { expect, it } from 'vite-plus/test';

const MIGRATION = '20261111100000_docker_review_fixes.sql';

/**
 * Opens an in-memory database with every migration before the Docker review fixes applied.
 */
function databaseBeforeMigration() {
  const database = new DatabaseSync(':memory:');
  const directory = new URL('../../../migrations/', import.meta.url);
  database.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(directory).toSorted((left, right) => left.localeCompare(right))) {
    if (file.endsWith('.sql') && file < MIGRATION) {
      database.exec(readFileSync(new URL(file, directory), 'utf8'));
    }
  }

  database.exec(
    `INSERT INTO docker_repositories (name, normalized_name) VALUES ('legacy', 'legacy')`,
  );
  return {
    database,
    migrate: () => database.exec(readFileSync(new URL(MIGRATION, directory), 'utf8')),
  };
}

it('backfills exact chunk references and keeps shared legacy keys until every owner releases them', () => {
  const { database, migrate } = databaseBeforeMigration();
  try {
    const insert =
      database.prepare(`INSERT INTO docker_uploads (id, repository_name, r2_key, r2_chunks_json, expires_at)
      VALUES (?, 'legacy', ?, ?, 1)`);
    for (const id of ['a', 'b']) {
      insert.run(
        id,
        `session-${id}`,
        JSON.stringify([{ key: 'legacy-shared', offset: 0, size: 1 }]),
      );
    }

    migrate();
    const owners = () =>
      database
        .prepare('SELECT upload_id FROM docker_upload_chunk_objects ORDER BY upload_id')
        .all();
    expect(owners()).toEqual([{ upload_id: 'a' }, { upload_id: 'b' }]);
    database.exec(`UPDATE docker_uploads SET r2_chunks_json = '[]' WHERE id = 'a'`);
    expect(owners()).toEqual([{ upload_id: 'b' }]);
    database.exec(`DELETE FROM docker_uploads WHERE id = 'b'`);
    expect(owners()).toEqual([]);
    insert.run('c', 'session-c', JSON.stringify([{ key: 'inserted', offset: 0, size: 1 }]));
    expect(owners()).toEqual([{ upload_id: 'c' }]);
    database.exec(`INSERT INTO docker_object_deletions (object_key) VALUES ('sweep')`);
    expect(
      database
        .prepare(`SELECT sweep_generation FROM docker_object_deletions WHERE object_key = 'sweep'`)
        .get(),
    ).toEqual({ sweep_generation: 0 });
    expect(() => database.exec(`UPDATE docker_object_deletions SET sweep_generation = -1`)).toThrow(
      'docker_object_deletions_sweep_generation_check',
    );
    expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(database.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
  } finally {
    database.close();
  }
});

it('indexes only object chunk entries, so a string entry neither aborts the migration nor later appends', () => {
  const { database, migrate } = databaseBeforeMigration();
  try {
    const insert =
      database.prepare(`INSERT INTO docker_uploads (id, repository_name, r2_key, r2_chunks_json, expires_at)
      VALUES (?, 'legacy', ?, ?, 1)`);
    insert.run(
      'strings',
      'session-strings',
      JSON.stringify(['docker/legacy/1-0', 7, null, { key: 'kept', offset: 0, size: 1 }]),
    );
    migrate();
    const owned = () =>
      database
        .prepare(
          'SELECT object_key, upload_id FROM docker_upload_chunk_objects ORDER BY object_key',
        )
        .all();
    expect(owned()).toEqual([{ object_key: 'kept', upload_id: 'strings' }]);
    database
      .prepare(
        `UPDATE docker_uploads SET r2_chunks_json = json_insert(r2_chunks_json, '$[#]', json_object('key', 'appended', 'offset', 1, 'size', 1)) WHERE id = 'strings'`,
      )
      .run();
    insert.run(
      'inserted',
      'session-inserted',
      JSON.stringify(['docker/legacy/2-0', { key: 'new', offset: 0, size: 1 }]),
    );
    expect(owned()).toEqual([
      { object_key: 'appended', upload_id: 'strings' },
      { object_key: 'kept', upload_id: 'strings' },
      { object_key: 'new', upload_id: 'inserted' },
    ]);
    expect(database.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
  } finally {
    database.close();
  }
});

// The 4,000 appends, each with its trigger writes, need far more than the default test timeout,
// so this test sets its own.
it('writes one reference row per appended chunk across 4,000 single-chunk appends', () => {
  const { database, migrate } = databaseBeforeMigration();
  try {
    migrate();
    database.exec(
      `INSERT INTO docker_uploads (id, repository_name, r2_key, expires_at) VALUES ('long', 'legacy', 'session-long', 1)`,
    );
    const append = database.prepare(
      `UPDATE docker_uploads SET r2_chunks_json = json_insert(r2_chunks_json, '$[#]', json_object('key', ?, 'offset', ?, 'size', 1)) WHERE id = 'long'`,
    );
    const changes = () =>
      Number(database.prepare('SELECT total_changes() AS changes').get()?.changes);
    const before = changes();
    for (let index = 0; index < 4000; index++) {
      append.run(`session-long.chunks/${index + 1}-${index}-write`, index);
    }

    // One session row update plus one reference insert per append, trigger writes included;
    // rewriting the whole set would write about 16 million rows.
    expect(changes() - before).toBe(8000);
    expect(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM docker_upload_chunk_objects WHERE upload_id = 'long'`,
        )
        .get(),
    ).toEqual({
      count: 4000,
    });
  } finally {
    database.close();
  }
}, 120_000);

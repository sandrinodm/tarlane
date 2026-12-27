import { applyD1Migrations } from 'cloudflare:test';
import { expect, it } from 'vitest';

import { testEnv } from '../../test/docker-auth.ts';
import { runDocker } from '../../test/run.ts';
import { runDockerCleanup } from './index.ts';

const migration = '20261111100000_docker_review_fixes.sql';
const repository = 'cleanup/pace';

/**
 * Counts queued pace keys due on or before `at`.
 */
function dueBy(at: number) {
  return testEnv.DB.prepare(
    "SELECT COUNT(*) AS count FROM docker_object_deletions WHERE created_at <= ? AND object_key LIKE 'docker/uploads/pace/%'",
  )
    .bind(at)
    .first<{ count: number }>();
}

it('paces the pre-migration backlog so deletions queued later are not held behind it', async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS.filter((entry) => entry.name < migration),
  );
  await testEnv.DB.prepare('INSERT INTO docker_repositories (name, normalized_name) VALUES (?, ?)')
    .bind(repository, repository)
    .run();
  // One committed session that recorded more chunks than a whole run's object
  // budget (5,000). The baseline never cleared chunk records on commit, so a
  // real backlog is mostly keys that are already gone from R2.
  const backlog = 6000;
  await testEnv.DB.prepare(`
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ? - 1)
    INSERT INTO docker_uploads (id, repository_name, status, r2_key, r2_chunks_json, expires_at)
    SELECT 'pace', ?, 'committed', 'docker/uploads/pace/data',
      json_group_array(json_object('key', 'docker/uploads/pace/data.chunks/' || i, 'offset', i, 'size', 1)), 4102444800
    FROM n
  `)
    .bind(backlog, repository)
    .run();

  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  const { now } = (await testEnv.DB.prepare('SELECT unixepoch() AS now').first<{
    now: number;
  }>()) ?? { now: 0 };
  // A deletion queued after the migration: its key sorts after the backlog, and it is due one
  // grace later.
  const queued = 'docker/manifests/cleanup/pace/replaced.json';
  await testEnv.BUCKET.put(queued, 'replaced manifest');
  await testEnv.DB.prepare(
    'INSERT INTO docker_object_deletions (object_key, writer_done, created_at) VALUES (?, 1, ?)',
  )
    .bind(queued, now + 1)
    .run();
  // 2,500 keys fall due per hour; the session key sorts first.
  await expect(dueBy(now + 59)).resolves.toEqual({ count: 2500 });
  await expect(dueBy(now + 60 * 60 + 59)).resolves.toEqual({ count: 5000 });
  await expect(dueBy(now + 2 * 60 * 60 + 59)).resolves.toEqual({ count: backlog + 1 });

  const result = await runDocker(testEnv, runDockerCleanup(now + 60 * 60 + 30));

  // The first run reaches the later deletion and leaves budget over.
  await expect(testEnv.BUCKET.head(queued)).resolves.toBeNull();
  expect(result.deletedObjects).toBe(2501);
  await expect(
    testEnv.DB.prepare('SELECT COUNT(*) AS count FROM docker_object_deletions').first<{
      count: number;
    }>(),
  ).resolves.toEqual({ count: backlog + 1 - 2500 });
});

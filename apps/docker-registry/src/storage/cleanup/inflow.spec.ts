import { beforeAll, describe, expect, it } from 'vitest';

import { applyDockerTestMigrations, testEnv } from '../../test/docker-auth.ts';
import { overrideR2 } from '../../test/r2-spy.ts';
import { runDocker } from '../../test/run.ts';
import { runDockerCleanup } from './index.ts';

const HOUR = 60 * 60;

/**
 * Builds the writer key for one inflow test hour and item index.
 */
function writerKey(hour: number, index: number): string {
  return `docker/blobs/inflow/w${hour}-${index}`;
}

/**
 * Builds the trigger-queued manifest key for one inflow test hour and item index.
 */
function triggerKey(hour: number, index: number): string {
  return `docker/manifests/inflow/t${hour}-${index}.json`;
}

describe('Docker cleanup under a steady inflow of queued keys', () => {
  beforeAll(applyDockerTestMigrations);

  it('deletes every queued key at most twice and keeps budget for prefix sweeps over 12 hourly runs', async () => {
    const repository = 'inflow/repo';
    await testEnv.DB.prepare(
      'INSERT INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
    )
      .bind(repository, repository)
      .run();
    const start = await testEnv.DB.prepare('SELECT unixepoch() + ? AS time')
      .bind(30 * 24 * HOUR)
      .first<{ time: number }>();
    const base = start?.time ?? 0;
    const deletes = new Map<string, number>();
    const bucket = overrideR2(testEnv.BUCKET, {
      delete: (keys) => {
        for (const key of Array.isArray(keys) ? keys : [keys]) {
          deletes.set(key, (deletes.get(key) ?? 0) + 1);
        }

        return testEnv.BUCKET.delete(keys);
      },
    });
    const perKind = 500;
    const runs: Array<{ deletedObjects: number; orphanedUploads: number; queued: number }> = [];

    const runHour = async (hour: number) => {
      const now = base + hour * HOUR;
      const indexes = [...Array(perKind).keys()];
      // Intents of writers that died an hour ago: nothing records their objects.
      await testEnv.DB.prepare(
        'INSERT INTO docker_object_deletions (object_key, created_at) SELECT ? || value, ? FROM json_each(?)',
      )
        .bind(`docker/blobs/inflow/w${hour}-`, now - HOUR - 1, JSON.stringify(indexes))
        .run();
      // Objects that rows let go of (GC, re-pushed manifests): the triggers queue them.
      await testEnv.DB.prepare(
        `
          INSERT INTO docker_manifests (repository_name, digest, media_type, size, manifest_json, r2_key)
          SELECT ?, 'sha256:' || printf('%064d', ? * 1000 + value), 'application/vnd.oci.image.manifest.v1+json', 2, '{}',
            ? || value || '.json'
          FROM json_each(?)
        `,
      )
        .bind(repository, hour, `docker/manifests/inflow/t${hour}-`, JSON.stringify(indexes))
        .run();
      await testEnv.DB.prepare('DELETE FROM docker_manifests WHERE repository_name = ?')
        .bind(repository)
        .run();
      // One upload prefix per hour whose session row is gone still needs its sweep.
      const prefix = `docker/uploads/inflow/${hour}/data`;
      await testEnv.BUCKET.put(`${prefix}.chunks/1-0-x`, 'stray');
      await testEnv.DB.prepare(
        'INSERT INTO docker_object_deletions (object_key, upload_id, created_at) VALUES (?, ?, 0)',
      )
        .bind(`${prefix}.writes/x`, `inflow-gone-${hour}`)
        .run();

      const result = await runDocker({ ...testEnv, BUCKET: bucket }, runDockerCleanup(now));

      const queued = await testEnv.DB.prepare(
        "SELECT COUNT(*) AS count FROM docker_object_deletions WHERE object_key LIKE 'docker/%/inflow/%' AND sweep_prefix IS NULL",
      ).first<{ count: number }>();
      runs.push({
        deletedObjects: result.deletedObjects,
        orphanedUploads: result.orphanedUploads,
        queued: queued?.count ?? 0,
      });
    };

    await Array.from({ length: 12 }, (_, hour) => hour).reduce(
      (chain, hour) => chain.then(() => runHour(hour)),
      Promise.resolve(),
    );

    const counts = [...deletes.entries()].filter(
      ([key]) => key.includes('/inflow/') && !key.includes('/uploads/'),
    );
    expect(Math.max(...counts.map(([, count]) => count))).toBe(2);
    // A trigger-queued key is deleted once; a writer's key once more after its lifetime
    // plus the grace.
    for (let hour = 0; hour < 12; hour += 1) {
      expect(deletes.get(triggerKey(hour, 0))).toBe(1);
      expect(deletes.get(writerKey(hour, 0))).toBe(hour + 7 <= 11 ? 2 : 1);
    }

    for (const [hour, run] of runs.entries()) {
      // New writer keys, new trigger keys, and the second delete of the writer keys of
      // seven hours ago.
      expect(run.deletedObjects).toBe(hour >= 7 ? 3 * perKind : 2 * perKind);
      // The queue holds at most seven hours of writer tombstones.
      expect(run.queued).toBeLessThanOrEqual(7 * perKind);
      // The run's object budget still reaches the prefix sweep.
      expect(run.orphanedUploads).toBeGreaterThanOrEqual(1);
    }

    await expect(testEnv.BUCKET.list({ prefix: 'docker/uploads/inflow/' })).resolves.toMatchObject({
      objects: [],
    });
  }, 300_000);
});

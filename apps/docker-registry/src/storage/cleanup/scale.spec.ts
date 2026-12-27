import { Predicate } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';

import type { Env } from '../../env.ts';

import { overrideD1, wrapD1Statement } from '../../test/d1-spy.ts';
import { applyDockerTestMigrations, testEnv } from '../../test/docker-auth.ts';
import { overrideR2, withUploadedDate } from '../../test/r2-spy.ts';
import { runDocker } from '../../test/run.ts';
import { UploadSessions } from '../uploads/index.ts';
import { runDockerCleanup } from './index.ts';

/**
 * One statement the cleanup or an append executed: its SQL, bound values and how long D1 took to
 * answer it (a whole batch is charged to each statement).
 */
type Executed = {
  query: string;
  values: Array<unknown>;
  milliseconds: number;
  rowsRead: number | undefined;
};

/**
 * Recorded D1 environment and captured statements.
 */
type RecordedStatementsEnv = {
  env: Env;
  executed: Array<Executed>;
};

/**
 * Extracts `meta.rows_read` from a D1 statement result when present.
 */
function extractRowsRead(result: unknown): number | undefined {
  if (!Predicate.isObject(result) || !('meta' in result) || !Predicate.isObject(result.meta)) {
    return undefined;
  }

  return 'rows_read' in result.meta && typeof result.meta.rows_read === 'number'
    ? result.meta.rows_read
    : undefined;
}

/**
 * Wraps `env.DB` so every executed statement, on its own or inside a batch, is recorded with its
 * bound values.
 */
function recordStatements(env: Env): RecordedStatementsEnv {
  const executed: Array<Executed> = [];
  const real = new WeakMap<
    D1PreparedStatement,
    { statement: D1PreparedStatement; query: string; values: Array<unknown> }
  >();
  const wrap = (
    statement: D1PreparedStatement,
    query: string,
    values: Array<unknown>,
  ): D1PreparedStatement => {
    let started = 0;
    const wrapped = wrapD1Statement(statement, {
      onBind: (bound, boundValues) => wrap(bound, query, boundValues),
      before: () => {
        started = performance.now();
      },
      after: (result) => {
        executed.push({
          query,
          values,
          milliseconds: performance.now() - started,
          rowsRead: extractRowsRead(result),
        });
      },
    });
    real.set(wrapped, { statement, query, values });
    return wrapped;
  };
  const db = overrideD1(env.DB, {
    prepare: (query: string) => wrap(env.DB.prepare(query), query, []),
    batch: async <T = unknown>(statements: Array<D1PreparedStatement>) => {
      const started = performance.now();
      const results = await env.DB.batch<T>(
        statements.map((statement) => real.get(statement)?.statement ?? statement),
      );
      const milliseconds = performance.now() - started;
      for (const statement of statements) {
        const known = real.get(statement);
        if (known !== undefined) {
          executed.push({
            query: known.query,
            values: known.values,
            milliseconds,
            rowsRead: undefined,
          });
        }
      }

      return results;
    },
  });
  return { env: { ...env, DB: db }, executed };
}

/**
 * Plan lines of a full table scan (an index scan reads `SCAN t USING INDEX ...`).
 */
function fullScans(plan: Array<string>): Array<string> {
  return plan.filter((detail) =>
    /^SCAN (docker_uploads|docker_object_deletions|u|d)$/.test(detail),
  );
}

describe('Docker cleanup on a grown database', () => {
  beforeAll(applyDockerTestMigrations);

  it('finds queue entries, sessions and flags through indexes, never by scanning every upload', async () => {
    const sessions = 20_000;
    const queued = 2000;
    await testEnv.DB.prepare(
      "INSERT OR IGNORE INTO docker_repositories (name, normalized_name) VALUES ('scale/app', 'scale/app')",
    ).run();
    // Upload rows are never deleted: committed sessions with three chunks each,
    // plus 50 active ones with twenty chunks, as after months of pushes.
    await testEnv.DB.prepare(
      `
        WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ? - 1)
        INSERT INTO docker_uploads (id, repository_name, status, r2_key, r2_chunks_json, expires_at, updated_at)
        SELECT 'scale-' || i, 'scale/app', CASE WHEN i < 50 THEN 'receiving' ELSE 'committed' END,
          'docker/uploads/scale/app/' || i || '/data',
          (SELECT json_group_array(json_object('key', 'docker/uploads/scale/app/' || i || '/data.chunks/' || c, 'offset', 0, 'size', 1))
            FROM (SELECT 1 AS c UNION ALL SELECT 2 UNION ALL SELECT 3)),
          unixepoch() + 86400, i
        FROM n
      `,
    )
      .bind(sessions)
      .run();
    // The queue: object keys, write markers of ended sessions, and write markers of active ones.
    await testEnv.DB.prepare(
      `
        WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ? - 1)
        INSERT INTO docker_object_deletions (object_key, upload_id, created_at)
        SELECT CASE WHEN i % 2 = 0 THEN 'docker/manifests/scale/app/' || i || '.json'
            ELSE 'docker/uploads/scale/app/' || (i % 200) || '/data.writes/' || i END,
          CASE WHEN i % 2 = 0 THEN NULL ELSE 'scale-' || (i % 200) END,
          0
        FROM n
      `,
    )
      .bind(queued)
      .run();
    // Sessions that still owe a sweep, so the generation-fenced clear runs.
    await testEnv.DB.prepare(
      "UPDATE docker_uploads SET cleanup_pending = 1, cleanup_generation = 3 WHERE id IN ('scale-100', 'scale-102', 'scale-104')",
    ).run();
    const recorded = recordStatements(testEnv);
    const upload = await runDocker(
      recorded.env,
      UploadSessions.use((uploads) => uploads.start('scale/app', null)),
    );
    await runDocker(
      recorded.env,
      UploadSessions.use((uploads) => uploads.append(upload, new TextEncoder().encode('bytes'))),
    );
    const orphan = 'docker/blobs/000-scale-reconciliation';
    await testEnv.BUCKET.put(orphan, 'late');
    const bucket = overrideR2(testEnv.BUCKET, {
      list: async (options) => {
        const page = await testEnv.BUCKET.list(options);
        return {
          ...page,
          objects: page.objects.map((object) =>
            object.key === orphan ? withUploadedDate(object, new Date(0)) : object,
          ),
        };
      },
    });
    const result = await runDocker(
      { ...recorded.env, BUCKET: bucket, DOCKER_ENABLE_DELETE: 'true' },
      runDockerCleanup(Math.floor(Date.now() / 1000) + 2 * 60 * 60),
    );
    // The run did the work the seeded rows ask for.
    expect(result.cleanedUploads).toBeGreaterThanOrEqual(3);
    expect(result.deletedObjects).toBe(queued / 2);
    await expect(
      testEnv.DB.prepare(
        "SELECT COUNT(*) AS count FROM docker_uploads WHERE id IN ('scale-100', 'scale-102', 'scale-104') AND cleanup_pending = 1",
      ).first(),
    ).resolves.toEqual({ count: 0 });
    // Markers of the 50 active sessions stay; the ones of ended sessions flagged them for a sweep.
    await expect(
      testEnv.DB.prepare(
        "SELECT COUNT(*) AS count FROM docker_object_deletions WHERE upload_id LIKE 'scale-%' AND upload_id NOT IN (SELECT id FROM docker_uploads WHERE status = 'receiving')",
      ).first(),
    ).resolves.toEqual({ count: 0 });
    await expect(
      testEnv.DB.prepare(
        "SELECT cleanup_pending FROM docker_uploads WHERE id = 'scale-151'",
      ).first(),
    ).resolves.toEqual({ cleanup_pending: 1 });

    const relevant = recorded.executed.filter(
      ({ query }) =>
        (query.includes('docker_uploads') || query.includes('docker_object_deletions')) &&
        (!query.includes('INSERT INTO') || query.includes('SELECT json_extract(c.value')),
    );
    const claim = relevant.find(({ query }) => query.includes('SELECT json_extract(c.value'));
    expect(claim).toBeDefined();
    await expect(testEnv.BUCKET.head(orphan)).resolves.toBeNull();
    expect(relevant.length).toBeGreaterThanOrEqual(8);
    const plans = await Promise.all(
      relevant.map(async ({ query, values }) => {
        const plan = await testEnv.DB.prepare(`EXPLAIN QUERY PLAN ${query}`)
          .bind(...values)
          .all<{ detail: string }>();
        const found = fullScans(plan.results.map((row) => row.detail));
        return found.length > 0
          ? [{ query: query.replaceAll(/\s+/g, ' ').trim(), scans: found }]
          : [];
      }),
    );
    const scans = plans.flat();
    expect(scans).toEqual([]);
    // Generous bound: the correlated forms took seconds per statement at this size.
    expect(Math.max(...relevant.map((statement) => statement.milliseconds))).toBeLessThan(1000);
  }, 120_000);

  it('keeps the object drain off a large backlog of prefix-sweep rows', async () => {
    const backlog = 20_000;
    const queued = 1000;
    // Sweep rows older than every queued key, of sessions whose rows are gone
    // (each run sweeps 200 of them), sitting where the drain's range starts.
    await testEnv.DB.prepare(
      `
        WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ? - 1)
        INSERT INTO docker_object_deletions (object_key, sweep_prefix, sweep_upload_id, created_at)
        SELECT 'docker/uploads/backlog/' || i || '/data.sweep', 'docker/uploads/backlog/' || i || '/data', 'backlog-' || i, 0
        FROM n
      `,
    )
      .bind(backlog)
      .run();
    await testEnv.DB.prepare(
      `
        WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ? - 1)
        INSERT INTO docker_object_deletions (object_key, created_at)
        SELECT 'docker/manifests/backlog/' || i || '.json', 1 FROM n
      `,
    )
      .bind(queued)
      .run();
    const recorded = recordStatements(testEnv);
    await runDocker(recorded.env, runDockerCleanup(Math.floor(Date.now() / 1000) + 2 * 60 * 60));

    const drain = recorded.executed.filter(({ query }) =>
      query.includes('SELECT d.object_key, d.upload_id FROM docker_object_deletions d'),
    );
    expect(drain.length).toBeGreaterThanOrEqual(1);
    // The first page reads its 1,000 due keys, not the 20,000 sweep rows in front of them.
    expect(drain[0]?.rowsRead).toBeLessThan(5000);
    const referenced = recorded.executed.find(
      ({ query }) =>
        query.includes('DELETE FROM docker_object_deletions') &&
        query.includes('OR EXISTS (SELECT 1 FROM docker_blobs'),
    );
    expect(referenced?.rowsRead).toBeLessThan(5000);
    await Promise.all(
      [...drain, ...(referenced === undefined ? [] : [referenced])].map(async (statement) => {
        const plan = await testEnv.DB.prepare(`EXPLAIN QUERY PLAN ${statement.query}`)
          .bind(...statement.values)
          .all<{ detail: string }>();
        expect(plan.results.map((row) => row.detail)).toContainEqual(
          expect.stringContaining('USING INDEX idx_docker_object_deletions_created'),
        );
      }),
    );
  }, 120_000);
});

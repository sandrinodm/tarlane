import { makeObjectStorage, ObjectStorage, StorageError } from '@tarlane/storage';
import { applyD1Migrations } from 'cloudflare:test';
import { Effect } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';

import { testEnv } from '../../test/env.ts';
import { runRegistry, runRegistryFailure } from '../../test/run.ts';
import {
  CACHE_FILL_ORPHAN_SECONDS,
  CACHE_FILL_SWEEP_CURSOR_KEY,
  cleanupQuarantine,
  OIDC_INSTALL_SESSION_RETENTION_SECONDS,
  QUARANTINE_RETENTION_SECONDS,
  QUARANTINE_SWEEP_CURSOR_KEY,
  runNpmCleanup,
  STAGED_SWEEP_CURSOR_KEY,
  sweepOrphanedCacheFills,
  sweepOrphanedStagedObjects,
} from './index.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

/**
 * Repeats bounded cache-fill sweeps until the target orphan disappears or `maxRuns` is reached.
 */
async function sweepUntilRemoved(
  orphan: string,
  later: number,
  maxRuns: number,
  runs = 0,
): Promise<number> {
  if (runs >= maxRuns || (await testEnv.BUCKET.head(orphan)) === null) {
    return runs;
  }

  await runRegistry(testEnv, sweepOrphanedCacheFills(later, { maxPages: 1, pageSize: 3 }));
  return sweepUntilRemoved(orphan, later, maxRuns, runs + 1);
}

/**
 * Builds an R2 object body whose `text()` rejects as though the stream reset mid-read.
 */
function failingCursorObject(key: string): R2ObjectBody {
  return {
    key,
    version: '1',
    size: 0,
    etag: '',
    httpEtag: '',
    checksums: { toJSON: () => ({}) },
    uploaded: new Date(0),
    storageClass: 'Standard',
    writeHttpMetadata: () => undefined,
    body: new ReadableStream<Uint8Array>(),
    bodyUsed: false,
    arrayBuffer: () => Promise.reject(new Error('stream reset')),
    bytes: () => Promise.reject(new Error('stream reset')),
    text: () => Promise.reject(new Error('stream reset')),
    json: () => Promise.reject(new Error('stream reset')),
    blob: () => Promise.reject(new Error('stream reset')),
  };
}

describe('npm cleanup', () => {
  it('fails every abandoned attempt when there are more than fit in one D1 statement', async () => {
    const prefix = `pub-many-${crypto.randomUUID()}`;
    const ids = Array.from({ length: 101 }, (_unused, index) => `${prefix}-${index}`);
    await Promise.all(
      ids.map((id) =>
        testEnv.DB.prepare(
          `INSERT INTO npm_publish_attempts (id, package_name, version, status, r2_key, started_at)
           VALUES (?, 'abandoned-many', '1.0.0', 'started', ?, 1)`,
        )
          .bind(id, `_staging/${id}/x`)
          .run(),
      ),
    );

    // A run handles at most 100 attempts; two runs cover all 101.
    await runRegistry(testEnv, runNpmCleanup());
    await runRegistry(testEnv, runNpmCleanup());
    const open = await testEnv.DB.prepare(
      "SELECT count(*) AS count FROM npm_publish_attempts WHERE id LIKE ? AND status = 'started'",
    )
      .bind(`${prefix}-%`)
      .first<{ count: number }>();
    expect(open).toEqual({ count: 0 });
  });

  it('deletes install session tokens long expired and keeps publish sessions and recent ones', async () => {
    const now = Math.floor(Date.now() / 1000);
    const old = now - OIDC_INSTALL_SESSION_RETENTION_SECONDS - 60;
    const oldInstall = await seedOidcSessionToken('install', old);
    const oldPublish = await seedOidcSessionToken('publish', old);
    const recentInstall = await seedOidcSessionToken('install', now - 60);

    const result = await runRegistry(testEnv, runNpmCleanup(now));
    const remaining = await testEnv.DB.prepare('SELECT id FROM npm_tokens WHERE id IN (?, ?, ?)')
      .bind(oldInstall, oldPublish, recentInstall)
      .all<{ id: string }>();

    expect(result.prunedInstallSessions).toBeGreaterThanOrEqual(1);
    expect(remaining.results.map((row) => row.id).toSorted()).toEqual(
      [oldPublish, recentInstall].toSorted(),
    );
    await expect(
      testEnv.DB.prepare('SELECT count(*) AS count FROM npm_oidc_sessions WHERE token_id = ?')
        .bind(oldInstall)
        .first(),
    ).resolves.toEqual({ count: 0 });
  });

  it('reaches an orphaned fill behind many permanent cache objects by continuing from the stored cursor', async () => {
    const tag = crypto.randomUUID();
    const permanentKeys = Array.from(
      { length: 8 },
      (_unused, index) => `npm-cache/aa-${tag}-${index}`,
    );
    await Promise.all(permanentKeys.map((key) => testEnv.BUCKET.put(key, 'permanent')));

    const orphan = `npm-cache/~zz-${tag}.tgz.fill-${crypto.randomUUID()}`;
    await testEnv.BUCKET.put(orphan, 'half written');
    const later = Math.floor(Date.now() / 1000) + CACHE_FILL_ORPHAN_SECONDS + 60;
    // One page of three objects per run cannot reach the orphan in one run.
    const runs = await sweepUntilRemoved(orphan, later, 500);

    expect(await testEnv.BUCKET.head(orphan)).toBeNull();
    expect(runs).toBeGreaterThan(1);
    expect(await testEnv.BUCKET.head(`npm-cache/aa-${tag}-0`)).not.toBeNull();
    // Cleaning up the leftovers of this test leaves the shared bucket as it was.
    await Promise.all(permanentKeys.map((key) => testEnv.BUCKET.delete(key)));

    await testEnv.BUCKET.delete(CACHE_FILL_SWEEP_CURSOR_KEY);
  });

  it('removes R2 objects of abandoned publish attempts and marks them failed', async () => {
    const attemptId = `pub-abandoned-${crypto.randomUUID()}`;
    const stagedKey = `_staging/${attemptId}/abandoned/1.0.0/abandoned-1.0.0.tgz`;
    const finalKey = `packages/abandoned/1.0.0/${attemptId}/abandoned-1.0.0.tgz`;
    await testEnv.BUCKET.put(stagedKey, 'staged');
    await testEnv.BUCKET.put(finalKey, 'final');
    await testEnv.DB.prepare(
      `
        INSERT INTO npm_publish_attempts (id, package_name, version, status, r2_key, started_at)
        VALUES (?, 'abandoned', '1.0.0', 'r2_uploaded', ?, 1)
      `,
    )
      .bind(attemptId, stagedKey)
      .run();

    const result = await runRegistry(testEnv, runNpmCleanup());
    expect(result.abandonedPublishes).toBeGreaterThanOrEqual(1);
    await expect(testEnv.BUCKET.get(stagedKey)).resolves.toBeNull();
    await expect(testEnv.BUCKET.get(finalKey)).resolves.toBeNull();
    await expect(
      testEnv.DB.prepare('SELECT status FROM npm_publish_attempts WHERE id = ?')
        .bind(attemptId)
        .first(),
    ).resolves.toMatchObject({ status: 'failed' });
  });

  it('retries final object deletion after an abandoned attempt was claimed', async () => {
    const id = `pub-retry-${crypto.randomUUID()}`;
    const key = `packages/interrupted/1.0.0/${id}/package.tgz`;
    await testEnv.BUCKET.put(key, 'interrupted');
    await testEnv.DB.prepare(`INSERT INTO npm_publish_attempts
      (id, package_name, version, status, r2_key, started_at)
      VALUES (?, 'interrupted', '1.0.0', 'r2_uploaded', ?, 1)`)
      .bind(id, `_staging/${id}/package.tgz`)
      .run();
    const storage = makeObjectStorage(testEnv.BUCKET);
    const outage = ObjectStorage.of({
      ...storage,
      delete: (keys) =>
        [keys].flat().includes(key)
          ? Effect.fail(new StorageError({ operation: 'delete', key, cause: 'offline' }))
          : storage.delete(keys),
    });
    const first = await runRegistry(
      testEnv,
      runNpmCleanup().pipe(Effect.provideService(ObjectStorage, outage)),
    );
    expect(first.abandonedPublishes).toBe(0);
    expect(await testEnv.BUCKET.head(key)).not.toBeNull();
    await runRegistry(testEnv, runNpmCleanup());
    expect(await testEnv.BUCKET.head(key)).toBeNull();
    expect(
      await testEnv.DB.prepare(
        'SELECT status, error_code, r2_key FROM npm_publish_attempts WHERE id = ?',
      )
        .bind(id)
        .first(),
    ).toEqual({ status: 'failed', error_code: 'E_ABANDONED', r2_key: null });
  });

  it('deletes quarantined artifacts once the retention window has passed', async () => {
    const key = `quarantine/evt-${crypto.randomUUID()}/packages/old/1.0.0/old-1.0.0.tgz`;
    await testEnv.BUCKET.put(key, 'yanked');

    const early = await runRegistry(testEnv, runNpmCleanup());
    await expect(testEnv.BUCKET.get(key).then((object) => object?.text())).resolves.toBe('yanked');

    const later = Math.floor(Date.now() / 1000) + QUARANTINE_RETENTION_SECONDS + 60;
    const swept = await runRegistry(testEnv, runNpmCleanup(later));

    expect(early.quarantinedObjects).toBe(0);
    expect(swept.quarantinedObjects).toBeGreaterThanOrEqual(1);
    await expect(testEnv.BUCKET.get(key)).resolves.toBeNull();
  });

  it('deletes orphaned upstream cache fill objects older than a day and keeps fresh and final objects', async () => {
    const base = `npm-cache/tarballs/npmjs/orphan-${crypto.randomUUID()}/orphan-1.0.0.tgz`;
    const fill = `${base}.fill-${crypto.randomUUID()}`;
    await testEnv.BUCKET.put(base, 'cached');
    await testEnv.BUCKET.put(fill, 'partial');

    const early = await runRegistry(testEnv, runNpmCleanup());
    await expect(testEnv.BUCKET.head(fill)).resolves.not.toBeNull();

    const later = Math.floor(Date.now() / 1000) + CACHE_FILL_ORPHAN_SECONDS + 60;
    const swept = await runRegistry(testEnv, runNpmCleanup(later));

    expect(early.orphanedCacheFills).toBe(0);
    expect(swept.orphanedCacheFills).toBeGreaterThanOrEqual(1);
    await expect(testEnv.BUCKET.head(fill)).resolves.toBeNull();
    await expect(testEnv.BUCKET.head(base)).resolves.not.toBeNull();
  });

  it('expires staged versions that were never reviewed', async () => {
    const id = `stg-${crypto.randomUUID()}`;
    const documentKey = `_staged/${id}/document.json`;
    const tarballKey = `_staged/${id}/stale-1.0.0.tgz`;
    await testEnv.BUCKET.put(documentKey, '{}');
    await testEnv.BUCKET.put(tarballKey, 'tarball');
    await testEnv.DB.prepare(
      `
        INSERT INTO npm_staged_versions
          (id, package_name, version, tag, access, shasum, document_r2_key, tarball_r2_key, actor_type, created_at)
        VALUES (?, 'stale', '1.0.0', 'latest', 'public', 'abc', ?, ?, 'user', 1)
      `,
    )
      .bind(id, documentKey, tarballKey)
      .run();

    const result = await runRegistry(testEnv, runNpmCleanup());
    expect(result.expiredStagedVersions).toBeGreaterThanOrEqual(1);
    await expect(
      testEnv.DB.prepare('SELECT id FROM npm_staged_versions WHERE id = ?').bind(id).first(),
    ).resolves.toBeNull();
    await expect(
      testEnv.DB.prepare('SELECT name FROM npm_packages WHERE name = ?').bind('stale').first(),
    ).resolves.toBeNull();
    await expect(testEnv.BUCKET.get(tarballKey)).resolves.toBeNull();
    await expect(
      testEnv.DB.prepare(
        "SELECT event_type FROM audit_logs WHERE event_type = 'npm.package.stage.expire' AND artifact_name = 'stale'",
      ).first(),
    ).resolves.toMatchObject({ event_type: 'npm.package.stage.expire' });
  });

  it('advances a persisted cursor across pages in cleanupQuarantine so unexpired keys cannot starve expired ones', async () => {
    const prefix = `quarantine/cursor-${crypto.randomUUID()}`;
    const unexpiredA = `${prefix}-a/item.tgz`;
    const unexpiredB = `${prefix}-b/item.tgz`;
    const expiredZ = `${prefix}-z/item.tgz`;
    await testEnv.BUCKET.put(unexpiredA, 'fresh-a');
    await testEnv.BUCKET.put(unexpiredB, 'fresh-b');
    await testEnv.BUCKET.put(expiredZ, 'old-z');

    const now = Math.floor(Date.now() / 1000);
    const oldDate = new Date((now - QUARANTINE_RETENTION_SECONDS - 60) * 1000);
    const freshDate = new Date((now - 60) * 1000);

    await runRegistry(
      testEnv,
      Effect.gen(function* () {
        const storage = yield* ObjectStorage;
        const paged = ObjectStorage.of({
          ...storage,
          list: (options) =>
            storage.list(options).pipe(
              Effect.map((listed) => ({
                ...listed,
                objects: listed.objects.map((object): R2Object => ({
                  key: object.key,
                  version: object.version,
                  size: object.size,
                  etag: object.etag,
                  httpEtag: object.httpEtag,
                  checksums: object.checksums,
                  uploaded: object.key === expiredZ ? oldDate : freshDate,
                  storageClass: object.storageClass,
                  writeHttpMetadata: (headers) => object.writeHttpMetadata(headers),
                })),
              })),
            ),
        });
        let removed = 0;
        for (let run = 0; run < 20; run += 1) {
          removed += yield* cleanupQuarantine(now, { maxPages: 1, pageSize: 1 }).pipe(
            Effect.provideService(ObjectStorage, paged),
          );
          if ((yield* storage.head(expiredZ)) === null) {
            break;
          }
        }

        expect(removed).toBeGreaterThanOrEqual(1);
      }),
    );

    expect(await testEnv.BUCKET.head(expiredZ)).toBeNull();
    expect(await testEnv.BUCKET.head(unexpiredA)).not.toBeNull();
    expect(await testEnv.BUCKET.head(unexpiredB)).not.toBeNull();
    // Sweep finishes the remaining pages and clears its cursor.
    await runRegistry(testEnv, cleanupQuarantine(now, { maxPages: 50, pageSize: 1000 }));
    expect(await testEnv.BUCKET.head(QUARANTINE_SWEEP_CURSOR_KEY)).toBeNull();
  });
});

/**
 * Seeds an OIDC session token of a kind that expires at a given time.
 */
async function seedOidcSessionToken(
  kind: 'publish' | 'install',
  expiresAt: number,
): Promise<string> {
  const tokenId = `tok-cleanup-${crypto.randomUUID()}`;
  await testEnv.DB.batch([
    testEnv.DB.prepare(
      `
        INSERT INTO npm_tokens (id, name, token_prefix, token_hash, token_mask, kind, can_publish, expires_at)
        VALUES (?, 'session', ?, ?, 'npm_****', 'oidc_session', 0, ?)
      `,
    ).bind(tokenId, `npm_${crypto.randomUUID().slice(0, 8)}`, crypto.randomUUID(), expiresAt),
    testEnv.DB.prepare(
      `
        INSERT INTO npm_oidc_sessions (token_id, kind, provider, provider_subject_hash, repository, expires_at)
        VALUES (?, ?, 'vercel', 'sha256:test', 'acme/web', ?)
      `,
    ).bind(tokenId, kind, expiresAt),
  ]);
  return tokenId;
}

describe('sweep cursor reads', () => {
  it.each([
    ['cache fills', CACHE_FILL_SWEEP_CURSOR_KEY, sweepOrphanedCacheFills],
    ['staged objects', STAGED_SWEEP_CURSOR_KEY, sweepOrphanedStagedObjects],
    ['quarantine', QUARANTINE_SWEEP_CURSOR_KEY, cleanupQuarantine],
  ] as const)(
    'fails the %s sweep with a StorageError when the stored cursor cannot be read',
    async (_name, key, sweep) => {
      const now = Math.floor(Date.now() / 1000);
      const error = await runRegistryFailure(
        testEnv,
        Effect.gen(function* () {
          const storage = yield* ObjectStorage;
          // The cursor object exists but its body stream fails.
          const failing = ObjectStorage.of({
            ...storage,
            get: (requested, options) =>
              requested === key
                ? Effect.succeed(failingCursorObject(key))
                : storage.get(requested, options),
          });
          return yield* sweep(now, { maxPages: 1, pageSize: 1 }).pipe(
            Effect.provideService(ObjectStorage, failing),
          );
        }),
      );
      expect(error).toMatchObject({ _tag: 'StorageError', operation: 'getText', key });
    },
  );
});

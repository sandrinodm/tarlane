import { packages, packageVersions } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { applyD1Migrations } from 'cloudflare:test';
import { Effect, Schema } from 'effect';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { ManagementActor } from './index.ts';

import { createDb } from '../../test/db.ts';
import { testEnv } from '../../test/env.ts';
import { publishDocument, put, seedToken } from '../../test/npm-fixtures.ts';
import { runRegistry, runRegistryFailure } from '../../test/run.ts';
import { applyDeprecations, unpublishPackage } from './index.ts';

// Publishing a hundred versions over HTTP takes a while on a busy machine.
vi.setConfig({ testTimeout: 120_000 });

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

/**
 * The audit row references a real token: `seedToken` ids are `token-<uuid>`, secrets `fnt_<uuid
 * without dashes>`.
 */
async function seededActor(): Promise<ManagementActor> {
  const secret = await seedToken('management-actor');
  const hex = secret.slice('fnt_'.length);
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return { tokenId: `token-${uuid}`, label: 'management spec', ipAddress: null, userAgent: null };
}

/**
 * Reads the package's current metadata revision.
 */
async function currentRevision(packageName: string): Promise<string> {
  const row = await runSql(
    Sql.first(
      { metadataRev: packages.fields.metadataRev },
      createDb(testEnv)`SELECT "npm_packages"."metadata_rev" AS "metadataRev"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageName}`,
    ),
  );
  if (row === undefined) {
    throw new Error('package missing');
  }

  return row.metadataRev;
}

/**
 * Counts the package's versions in a status.
 */
async function countVersions(packageName: string, status: 'active' | 'yanked'): Promise<number> {
  const rows = await runSql(
    Sql.rows(
      { version: packageVersions.fields.version },
      createDb(testEnv)`SELECT "npm_package_versions"."version"
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${packageName}) AND ("npm_package_versions"."status" = ${status}))`,
    ),
  );
  return rows.length;
}

/**
 * Publishes `count` versions `1.0.0` .. `1.0.(count-1)` of a fresh package.
 */
async function publishMany(
  token: string,
  packageName: string,
  count: number,
  patch = 0,
): Promise<void> {
  if (patch >= count) {
    return;
  }

  const response = await put(token, packageName, publishDocument(packageName, `1.0.${patch}`));
  expect(response.status).toBe(200);
  await publishMany(token, packageName, count, patch + 1);
}

describe('unpublish revision guard', () => {
  it('refuses with 409 and changes nothing when a version was published after the revision check', async () => {
    const token = await seedToken('management-race');
    const actor = await seededActor();
    const packageName = `race-${crypto.randomUUID()}`;
    await publishMany(token, packageName, 1);
    const rev = await currentRevision(packageName);

    const error = await runRegistryFailure(
      testEnv,
      Effect.gen(function* () {
        const database = yield* Database;
        // The revision check has passed; another client publishes 1.1.0 before the mutation batch runs.
        const racing = Database.of({
          ...database,
          query: (operation, run) =>
            operation === 'management.unpublish'
              ? Effect.promise(() =>
                  put(token, packageName, publishDocument(packageName, '1.1.0')),
                ).pipe(Effect.andThen(database.query(operation, run)))
              : database.query(operation, run),
        });
        return yield* unpublishPackage(packageName, rev, actor).pipe(
          Effect.provideService(Database, racing),
        );
      }),
    );
    expect(error).toMatchObject({ status: 409, code: 'E_REVISION_CONFLICT' });
    expect(await countVersions(packageName, 'yanked')).toBe(0);
    expect(await countVersions(packageName, 'active')).toBe(2);
  });
});

describe('unpublish revision guard edge cases', () => {
  it('refuses with 409 when the package row was deleted after the revision check', async () => {
    const token = await seedToken('management-race-deleted');
    const actor = await seededActor();
    const packageName = `race-deleted-${crypto.randomUUID()}`;
    await publishMany(token, packageName, 2);
    const rev = await currentRevision(packageName);

    const error = await runRegistryFailure(
      testEnv,
      Effect.gen(function* () {
        const database = yield* Database;
        // The revision check has passed; the package is purged before the mutation batch runs.
        const racing = Database.of({
          ...database,
          query: (operation, run) =>
            operation === 'management.unpublish'
              ? Effect.promise(() =>
                  testEnv.DB.prepare('DELETE FROM npm_packages WHERE name = ?')
                    .bind(packageName)
                    .run(),
                ).pipe(Effect.andThen(database.query(operation, run)))
              : database.query(operation, run),
        });
        return yield* unpublishPackage(packageName, rev, actor).pipe(
          Effect.provideService(Database, racing),
        );
      }),
    );
    expect(error).toMatchObject({ status: 409, code: 'E_REVISION_CONFLICT' });
  });

  it('does not report an unrelated arithmetic failure in the batch as a revision conflict', async () => {
    const token = await seedToken('management-overflow');
    const actor = await seededActor();
    const packageName = `overflow-${crypto.randomUUID()}`;
    await publishMany(token, packageName, 2);
    const rev = await currentRevision(packageName);

    const error = await runRegistryFailure(
      testEnv,
      Effect.gen(function* () {
        const database = yield* Database;
        // The batch fails with SQLite's `integer overflow` for a reason that has nothing to do with the revision.
        const failing = Database.of({
          ...database,
          query: (operation, run) =>
            operation === 'management.unpublish'
              ? database
                  .query(operation, (db) =>
                    Sql.batch(db, [
                      Sql.rows(
                        { value: Schema.Number },
                        db`SELECT abs(-9223372036854775808) AS "value"
FROM "npm_packages" LIMIT ${1}`,
                      ),
                    ]),
                  )
                  .pipe(Effect.andThen(database.query(operation, run)))
              : database.query(operation, run),
        });
        return yield* unpublishPackage(packageName, rev, actor).pipe(
          Effect.provideService(Database, failing),
        );
      }),
    );
    expect(error).toMatchObject({ _tag: 'DatabaseError' });
    expect(error).not.toMatchObject({ status: 409 });
    expect(await countVersions(packageName, 'active')).toBe(2);
  });
});

describe('deprecation revision guard', () => {
  it('refuses with 409 and keeps the concurrent change when the package changed after it was read', async () => {
    const token = await seedToken('management-deprecate-race');
    const actor = await seededActor();
    const packageName = `deprecate-race-${crypto.randomUUID()}`;
    await publishMany(token, packageName, 1);

    const error = await runRegistryFailure(
      testEnv,
      Effect.gen(function* () {
        const database = yield* Database;
        // The manifests have been read; another client publishes 1.1.0 before the deprecation batch runs.
        const racing = Database.of({
          ...database,
          query: (operation, run) =>
            operation === 'management.deprecate'
              ? Effect.promise(() =>
                  put(token, packageName, publishDocument(packageName, '1.1.0')),
                ).pipe(Effect.andThen(database.query(operation, run)))
              : database.query(operation, run),
        });
        return yield* applyDeprecations(
          packageName,
          { name: packageName, versions: { '1.0.0': { deprecated: 'use 2' } } },
          actor,
        ).pipe(Effect.provideService(Database, racing));
      }),
    );
    expect(error).toMatchObject({ status: 409, code: 'E_REVISION_CONFLICT' });
    const deprecated = await runSql(
      Sql.first(
        { deprecated: packageVersions.fields.deprecated },
        createDb(testEnv)`SELECT "npm_package_versions"."deprecated"
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${packageName}) AND ("npm_package_versions"."version" = ${'1.0.0'}))`,
      ),
    );
    expect(deprecated?.deprecated ?? null).toBeNull();
    expect(await countVersions(packageName, 'active')).toBe(2);
  });

  it('applies a deprecation when nothing changed in between', async () => {
    const token = await seedToken('management-deprecate');
    const actor = await seededActor();
    const packageName = `deprecate-${crypto.randomUUID()}`;
    await publishMany(token, packageName, 1);
    const before = await currentRevision(packageName);

    const changed = await runRegistry(
      testEnv,
      applyDeprecations(
        packageName,
        { name: packageName, versions: { '1.0.0': { deprecated: 'use 2' } } },
        actor,
      ),
    );
    expect(changed).toBe(1);
    expect(await currentRevision(packageName)).not.toBe(before);
  });

  it('rejects deprecation messages longer than 2048 characters before mutating D1', async () => {
    const token = await seedToken('management-deprecate-limit');
    const actor = await seededActor();
    const packageName = `deprecate-limit-${crypto.randomUUID()}`;
    await publishMany(token, packageName, 1);

    const error = await runRegistryFailure(
      testEnv,
      applyDeprecations(
        packageName,
        { name: packageName, versions: { '1.0.0': { deprecated: 'x'.repeat(2049) } } },
        actor,
      ),
    );
    expect(error).toMatchObject({ status: 400, code: 'E_PUBLISH_INVALID' });

    const accepted = await runRegistry(
      testEnv,
      applyDeprecations(
        packageName,
        { name: packageName, versions: { '1.0.0': { deprecated: 'x'.repeat(2048) } } },
        actor,
      ),
    );
    expect(accepted).toBe(1);
  });

  it('ignores an unchanged message over the limit but refuses a new one', async () => {
    const token = await seedToken('management-deprecate-legacy');
    const actor = await seededActor();
    const packageName = `deprecate-legacy-${crypto.randomUUID()}`;
    await publishMany(token, packageName, 2);
    const legacy = 'x'.repeat(3000);
    await testEnv.DB.prepare(
      "UPDATE npm_package_versions SET deprecated = ? WHERE package_name = ? AND version = '1.0.0'",
    )
      .bind(legacy, packageName)
      .run();
    const deprecate = (first: string, second: string) =>
      applyDeprecations(
        packageName,
        {
          name: packageName,
          versions: { '1.0.0': { deprecated: first }, '1.0.1': { deprecated: second } },
        },
        actor,
      );
    await expect(runRegistry(testEnv, deprecate(legacy, 'use 2'))).resolves.toBe(1);
    await expect(
      runRegistryFailure(testEnv, deprecate(`${legacy}y`, 'use 2')),
    ).resolves.toMatchObject({ status: 400, code: 'E_PUBLISH_INVALID' });
    // The long message can still be shortened or removed.
    await expect(runRegistry(testEnv, deprecate('', 'use 2'))).resolves.toBe(1);
  });
});

describe('unpublish OIDC revocation', () => {
  it('revokes organization-granted OIDC sessions and bumps workload auth_version when unpublishing all versions', async () => {
    const admin = await seedToken('unpublish-org-oidc');
    const actor = await seededActor();
    const slug = `unpuborg${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const orgId = `org_${crypto.randomUUID().replaceAll('-', '').slice(0, 21)}`;
    await testEnv.DB.prepare(
      'INSERT INTO npm_organizations (id, slug, scope, display_name) VALUES (?, ?, ?, ?)',
    )
      .bind(orgId, slug, `@${slug}`, slug)
      .run();
    const packageName = `@${slug}/widget`;
    expect((await put(admin, packageName, publishDocument(packageName, '1.0.0'))).status).toBe(200);

    const workloadId = `wl_${crypto.randomUUID().replaceAll('-', '').slice(0, 21)}`;
    const tokenId = `tok_oidc_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const futureExpiry = Math.floor(Date.now() / 1000) + 3600;
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        `INSERT INTO workloads (id, name, provider, claims_json, subject_owner_id, subject_id, audience, auth_version)
         VALUES (?, 'org-ci', 'github', '{}', 'owner-1', 'repo-1', 'https://npm.test', 1)`,
      ).bind(workloadId),
      testEnv.DB.prepare(
        `INSERT INTO npm_workload_grants (id, workload_id, organization_id, permission, allow_publish)
         VALUES (?, ?, ?, 'publish', 1)`,
      ).bind(`wg_${crypto.randomUUID().replaceAll('-', '').slice(0, 21)}`, workloadId, orgId),
      testEnv.DB.prepare(
        `INSERT INTO npm_tokens (id, name, token_prefix, token_hash, token_mask, kind, can_publish, expires_at)
         VALUES (?, 'oidc-org-session', ?, ?, 'npm_****', 'oidc_session', 1, ?)`,
      ).bind(tokenId, `npm_${crypto.randomUUID().slice(0, 8)}`, crypto.randomUUID(), futureExpiry),
      testEnv.DB.prepare(
        `INSERT INTO npm_oidc_sessions (token_id, kind, provider, provider_subject_hash, repository, expires_at)
         VALUES (?, 'publish', 'github', 'sha256:test', 'acme/widget', ?)`,
      ).bind(tokenId, futureExpiry),
      testEnv.DB.prepare(
        `INSERT INTO npm_token_scopes (token_id, entity, action, target) VALUES (?, 'package', 'publish', ?)`,
      ).bind(tokenId, packageName),
      testEnv.DB.prepare(
        `INSERT INTO npm_oidc_session_workloads (token_id, workload_id) VALUES (?, ?)`,
      ).bind(tokenId, workloadId),
    ]);

    const removed = await runRegistry(
      testEnv,
      unpublishPackage(packageName, await currentRevision(packageName), actor),
    );
    expect(removed).toEqual(['1.0.0']);

    const tokenRow = await testEnv.DB.prepare('SELECT revoked_at FROM npm_tokens WHERE id = ?')
      .bind(tokenId)
      .first<{ revoked_at: number | null }>();
    const workloadRow = await testEnv.DB.prepare('SELECT auth_version FROM workloads WHERE id = ?')
      .bind(workloadId)
      .first<{ auth_version: number }>();
    expect(tokenRow?.revoked_at).not.toBeNull();
    expect(workloadRow?.auth_version).toBe(2);
  });
});

describe('unpublish with many versions', () => {
  it.each([100, 101])(
    'yanks every version of a package with %i versions in one batch',
    async (count) => {
      const token = await seedToken(`management-many-${count}`);
      const actor = await seededActor();
      const packageName = `many-${count}-${crypto.randomUUID()}`;
      await publishMany(token, packageName, count);

      const removed = await runRegistry(
        testEnv,
        unpublishPackage(packageName, await currentRevision(packageName), actor),
      );
      expect(removed).toHaveLength(count);
      expect(await countVersions(packageName, 'active')).toBe(0);
      expect(await countVersions(packageName, 'yanked')).toBe(count);
    },
  );
});

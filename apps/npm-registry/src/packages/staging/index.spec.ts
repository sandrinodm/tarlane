import { it } from '@effect/vitest';
import { Database, DatabaseError } from '@tarlane/db/d1';
import { makeObjectStorage, ObjectStorage, StorageError } from '@tarlane/storage';
import { applyD1Migrations } from 'cloudflare:test';
import { Effect, Exit, Fiber } from 'effect';
import { beforeAll, describe, expect } from 'vitest';

import { authenticateRequest } from '../../auth/tokens.ts';
import { parseJsonRecord } from '../../runtime/json.ts';
import { testEnv } from '../../test/env.ts';
import { publishDocument, seedOrganization, seedToken } from '../../test/npm-fixtures.ts';
import { seedOidcWorkload, seedOidcWorkloadGrant } from '../../test/oidc.ts';
import { registryTestLayer, runRegistry, runRegistryFailure } from '../../test/run.ts';
import { runNpmCleanup, sweepOrphanedStagedObjects } from '../cleanup/index.ts';
import { setPublishPolicy } from '../management/index.ts';
import { PUBLIC_PACKAGE_ADMIN_ONLY } from '../publish/index.ts';
import { setPackageVisibility } from '../visibility.ts';
import {
  approveStagedVersion,
  deleteStagedVersion,
  getStagedTarball,
  getStagedVersion,
  getVersionStatus,
  listStagedVersions,
  STAGED_VERSION_TTL_SECONDS,
  stageVersion,
} from './index.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

/**
 * Authenticates a seeded token the way a request would.
 */
async function authenticate(secret: string) {
  const token = await runRegistry(
    testEnv,
    authenticateRequest(
      new Request('http://localhost/', { headers: { Authorization: `Bearer ${secret}` } }),
    ),
  );
  if (token === null) {
    throw new Error('seeded token not found');
  }

  return token;
}

/**
 * Lists the objects staged under `_staged/` that belong to one package fixture.
 */
async function stagedKeys(): Promise<Array<string>> {
  const listed = await testEnv.BUCKET.list({ prefix: '_staged/' });
  return listed.objects.map((object) => object.key);
}

describe('staging uploads', () => {
  it('removes the staged document when the tarball write fails', async () => {
    const secret = await seedToken('staging-fail');
    const token = await authenticate(secret);
    const packageName = `stage-fail-${crypto.randomUUID()}`;
    const document = publishDocument(packageName, '1.0.0');
    const before = new Set(await stagedKeys());
    const storage = makeObjectStorage(testEnv.BUCKET);
    const failingTarball = ObjectStorage.of({
      ...storage,
      put: (key, value, options) =>
        key.endsWith('.tgz')
          ? Effect.fail(
              new StorageError({ operation: 'put', key, cause: new Error('R2 unavailable') }),
            )
          : storage.put(key, value, options),
    });
    const exit = await runRegistry(
      testEnv,
      Effect.exit(
        stageVersion(packageName, document, token, {
          tokenId: token.id,
          label: 'spec',
          ipAddress: null,
          userAgent: null,
        }).pipe(Effect.provideService(ObjectStorage, failingTarball)),
      ),
    );
    expect(exit._tag).toBe('Failure');
    expect((await stagedKeys()).filter((key) => !before.has(key))).toEqual([]);
  });

  it.effect(
    'keeps both staged objects after interruption hides a committed insert, including through the orphan sweep',
    () => {
      const name = `stage-interrupted-${crypto.randomUUID()}`;
      const futureSweepAt = Math.floor(Date.now() / 1000) + 3 * 86_400;
      return Effect.gen(function* () {
        const secret = yield* Effect.promise(() => seedToken('staging-interrupted'));
        const token = yield* Effect.promise(() => authenticate(secret));
        const document = yield* Effect.promise(async () => publishDocument(name, '1.0.0'));
        const database = yield* Database;
        let committed!: () => void;
        let release!: () => void;
        const commit = new Promise<void>((resolve) => {
          committed = resolve;
        });
        const response = new Promise<void>((resolve) => {
          release = resolve;
        });
        const delayed = Database.of({
          ...database,
          query: (operation, run) =>
            database.query(operation, (db) =>
              Effect.tap(run(db), () =>
                Effect.promise(async () => {
                  if (operation === 'staging.insert') {
                    committed();
                    await response;
                  }
                }),
              ),
            ),
        });
        const fiber = yield* Effect.forkChild(
          stageVersion(name, document, token, {
            tokenId: token.id,
            label: 'spec',
            ipAddress: null,
            userAgent: null,
          }).pipe(Effect.provideService(Database, delayed)),
        );
        yield* Effect.promise(() => commit);
        yield* Fiber.interrupt(fiber);
        release();
        const row = yield* Effect.promise(() =>
          testEnv.DB.prepare(
            'SELECT document_r2_key, tarball_r2_key FROM npm_staged_versions WHERE package_name = ?',
          )
            .bind(name)
            .first<{ document_r2_key: string; tarball_r2_key: string }>(),
        );
        expect(row).not.toBeNull();
        const keys = [row!.document_r2_key, row!.tarball_r2_key];
        for (const key of keys) {
          expect(yield* Effect.promise(() => testEnv.BUCKET.head(key))).not.toBeNull();
        }

        yield* sweepOrphanedStagedObjects(futureSweepAt, {
          maxPages: 100,
          pageSize: 1000,
        });
        for (const key of keys) {
          expect(yield* Effect.promise(() => testEnv.BUCKET.head(key))).not.toBeNull();
        }
      }).pipe(Effect.provide(registryTestLayer(testEnv)));
    },
  );

  it.effect('removes both staged objects when the insert is rejected without committing', () => {
    const name = `stage-rejected-${crypto.randomUUID()}`;
    return Effect.gen(function* () {
      const secret = yield* Effect.promise(() => seedToken('staging-rejected'));
      const token = yield* Effect.promise(() => authenticate(secret));
      const document = yield* Effect.promise(async () => publishDocument(name, '1.0.0'));
      const actor = { tokenId: token.id, label: 'spec', ipAddress: null, userAgent: null };
      const firstId = yield* stageVersion(name, document, token, actor);
      const before = new Set(yield* Effect.promise(stagedKeys));
      // Staging the same version again reaches the insert, where the unique staged version aborts
      // the whole batch.
      const error = yield* stageVersion(name, document, token, actor).pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: 'RegistryError', status: 409, code: 'E_VERSION_EXISTS' });
      expect((yield* Effect.promise(stagedKeys)).filter((key) => !before.has(key))).toEqual([]);
      expect(
        yield* Effect.promise(() => testEnv.BUCKET.head(`_staged/${firstId}/document.json`)),
      ).not.toBeNull();
    }).pipe(Effect.provide(registryTestLayer(testEnv)));
  });

  it.effect.each([
    {
      failure: 'a database error',
      fail: () =>
        Effect.fail(
          new DatabaseError({
            operation: 'staging.insert',
            cause: new Error('Network connection lost'),
          }),
        ),
    },
    { failure: 'a defect', fail: () => Effect.die(new Error('defect after commit')) },
  ])(
    'keeps both staged objects when $failure hides a committed insert, including through the orphan sweep',
    ({ fail }) => {
      const name = `stage-unobserved-${crypto.randomUUID()}`;
      const futureSweepAt = Math.floor(Date.now() / 1000) + 3 * 86_400;
      return Effect.gen(function* () {
        const secret = yield* Effect.promise(() => seedToken('staging-unobserved'));
        const token = yield* Effect.promise(() => authenticate(secret));
        const document = yield* Effect.promise(async () => publishDocument(name, '1.0.0'));
        const database = yield* Database;
        const exit = yield* stageVersion(name, document, token, {
          tokenId: token.id,
          label: 'spec',
          ipAddress: null,
          userAgent: null,
        }).pipe(
          Effect.provideService(
            Database,
            Database.of({
              ...database,
              // The real batch commits, then its result is lost.
              query: (operation, run) =>
                operation === 'staging.insert'
                  ? database.query(operation, run).pipe(Effect.andThen(fail()))
                  : database.query(operation, run),
            }),
          ),
          Effect.exit,
        );
        expect(Exit.isFailure(exit)).toBe(true);
        const row = yield* Effect.promise(() =>
          testEnv.DB.prepare(
            'SELECT document_r2_key, tarball_r2_key FROM npm_staged_versions WHERE package_name = ?',
          )
            .bind(name)
            .first<{ document_r2_key: string; tarball_r2_key: string }>(),
        );
        expect(row).not.toBeNull();
        const keys = [row!.document_r2_key, row!.tarball_r2_key];
        for (const key of keys) {
          expect(yield* Effect.promise(() => testEnv.BUCKET.head(key))).not.toBeNull();
        }

        yield* sweepOrphanedStagedObjects(futureSweepAt, {
          maxPages: 100,
          pageSize: 1000,
        });
        for (const key of keys) {
          expect(yield* Effect.promise(() => testEnv.BUCKET.head(key))).not.toBeNull();
        }
      }).pipe(Effect.provide(registryTestLayer(testEnv)));
    },
  );

  it.effect(
    'keeps both staged objects after a database error that wrote nothing until the orphan sweep',
    () => {
      const name = `stage-unwritten-${crypto.randomUUID()}`;
      const futureSweepAt = Math.floor(Date.now() / 1000) + 3 * 86_400;
      return Effect.gen(function* () {
        const secret = yield* Effect.promise(() => seedToken('staging-unwritten'));
        const token = yield* Effect.promise(() => authenticate(secret));
        const document = yield* Effect.promise(async () => publishDocument(name, '1.0.0'));
        const before = new Set(yield* Effect.promise(stagedKeys));
        const database = yield* Database;
        const error = yield* stageVersion(name, document, token, {
          tokenId: token.id,
          label: 'spec',
          ipAddress: null,
          userAgent: null,
        }).pipe(
          Effect.provideService(Database, {
            ...database,
            query: (operation, run) =>
              operation === 'staging.insert'
                ? Effect.fail(
                    new DatabaseError({ operation, cause: new Error('Network connection lost') }),
                  )
                : database.query(operation, run),
          }),
          Effect.flip,
        );
        expect(error._tag).toBe('DatabaseError');
        const added = (yield* Effect.promise(stagedKeys)).filter((key) => !before.has(key));
        // An unobserved outcome is not proof that nothing was written, so the objects wait for the
        // sweep.
        expect(added).toHaveLength(2);
        yield* sweepOrphanedStagedObjects(futureSweepAt, {
          maxPages: 100,
          pageSize: 1000,
        });
        yield* sweepOrphanedStagedObjects(futureSweepAt, {
          maxPages: 100,
          pageSize: 1000,
        });
        for (const key of added) {
          expect(yield* Effect.promise(() => testEnv.BUCKET.head(key))).toBeNull();
        }
      }).pipe(Effect.provide(registryTestLayer(testEnv)));
    },
  );

  it('sweeps staged objects that have no staged version row once they are a day old, and keeps the rest', async () => {
    const secret = await seedToken('staging-sweep');
    const token = await authenticate(secret);
    const packageName = `stage-sweep-${crypto.randomUUID()}`;
    const document = publishDocument(packageName, '1.0.0');
    const stageId = await runRegistry(
      testEnv,
      stageVersion(packageName, document, token, {
        tokenId: token.id,
        label: 'spec',
        ipAddress: null,
        userAgent: null,
      }),
    );
    const orphanId = crypto.randomUUID();
    await testEnv.BUCKET.put(`_staged/${orphanId}/document.json`, '{}');
    const later = Math.floor(Date.now() / 1000) + 2 * 24 * 60 * 60;

    // Young objects are never touched, whether or not they have a row.
    await runRegistry(
      testEnv,
      sweepOrphanedStagedObjects(Math.floor(Date.now() / 1000), { maxPages: 1000, pageSize: 1000 }),
    );
    expect(await testEnv.BUCKET.head(`_staged/${orphanId}/document.json`)).not.toBeNull();

    await runRegistry(
      testEnv,
      sweepOrphanedStagedObjects(later, { maxPages: 1000, pageSize: 1000 }),
    );

    expect(await testEnv.BUCKET.head(`_staged/${orphanId}/document.json`)).toBeNull();
    expect(await testEnv.BUCKET.head(`_staged/${stageId}/document.json`)).not.toBeNull();
  });
});

/**
 * Seeds an administrator token with the actor its requests are attributed to.
 */
async function seedAdmin(label: string) {
  const token = await authenticate(await seedToken(label));
  return { token, actor: { tokenId: token.id, label, ipAddress: null, userAgent: null } };
}

/**
 * Stages one version of a package and returns the stage id.
 */
async function stage(
  admin: Awaited<ReturnType<typeof seedAdmin>>,
  packageName: string,
  options: { version?: string; access?: string } = {},
) {
  const { access, version = '1.0.0' } = options;
  const published = publishDocument(packageName, version);
  const document = access === undefined ? published : { ...published, access };
  return runRegistry(testEnv, stageVersion(packageName, document, admin.token, admin.actor));
}

/**
 * Moves a staged version past its review period.
 */
async function expireStage(stageId: string) {
  await testEnv.DB.prepare('UPDATE npm_staged_versions SET created_at = ? WHERE id = ?')
    .bind(Math.floor(Date.now() / 1000) - STAGED_VERSION_TTL_SECONDS - 60, stageId)
    .run();
}

/**
 * Reads the settings of a package row, or null when the row is gone.
 */
function packageSettings(packageName: string) {
  return testEnv.DB.prepare(
    `SELECT visibility, visibility_pending AS pending, publish_requires_tfa AS requiresTfa
     FROM npm_packages WHERE name = ?`,
  )
    .bind(packageName)
    .first();
}

describe('settings of a staged first version', () => {
  it.each([
    { chosen: 'private' as const, access: undefined, expected: 'private' },
    { chosen: 'public' as const, access: undefined, expected: 'public' },
    { chosen: 'public' as const, access: 'restricted', expected: 'private' },
  ])(
    'approves with $expected visibility after $chosen was chosen and access is $access',
    async ({ chosen, access, expected }) => {
      const admin = await seedAdmin('stage-visibility-admin');
      const reviewer = await seedAdmin('stage-visibility-reviewer');
      const packageName = `stage-visibility-${crypto.randomUUID()}`;
      const stageId = await stage(admin, packageName, access === undefined ? {} : { access });
      await runRegistry(
        testEnv,
        setPackageVisibility({ packageName, visibility: chosen, tokenId: admin.token.id }),
      );

      await runRegistry(testEnv, approveStagedVersion(reviewer.token, stageId, reviewer.actor));

      await expect(packageSettings(packageName)).resolves.toMatchObject({
        visibility: expected,
        pending: 0,
      });
    },
  );

  it('keeps a public choice for a scoped package whose document names no access', async () => {
    const scope = `@stage${crypto.randomUUID().slice(0, 8)}`;
    await seedOrganization(scope);
    const admin = await seedAdmin('stage-scoped-admin');
    const reviewer = await seedAdmin('stage-scoped-reviewer');
    const chosenName = `${scope}/chosen`;
    const defaultName = `${scope}/default`;
    const chosenStage = await stage(admin, chosenName);
    const defaultStage = await stage(admin, defaultName);
    await runRegistry(
      testEnv,
      setPackageVisibility({
        packageName: chosenName,
        visibility: 'public',
        tokenId: admin.token.id,
      }),
    );

    await runRegistry(testEnv, approveStagedVersion(reviewer.token, chosenStage, reviewer.actor));
    await runRegistry(testEnv, approveStagedVersion(reviewer.token, defaultStage, reviewer.actor));

    await expect(packageSettings(chosenName)).resolves.toMatchObject({ visibility: 'public' });
    await expect(packageSettings(defaultName)).resolves.toMatchObject({
      visibility: 'private',
      pending: 0,
    });
  });

  it('keeps a private choice made while the approval is being written', async () => {
    const admin = await seedAdmin('stage-visibility-race-admin');
    const reviewer = await seedAdmin('stage-visibility-race-reviewer');
    const packageName = `stage-visibility-race-${crypto.randomUUID()}`;
    const stageId = await stage(admin, packageName);

    await runRegistry(
      testEnv,
      Effect.gen(function* () {
        const database = yield* Database;
        yield* approveStagedVersion(reviewer.token, stageId, reviewer.actor).pipe(
          Effect.provideService(Database, {
            ...database,
            query: (operation, run) =>
              operation === 'publish.activate'
                ? setPackageVisibility({
                    packageName,
                    visibility: 'private',
                    tokenId: admin.token.id,
                  }).pipe(
                    Effect.provideService(Database, database),
                    Effect.orDie,
                    Effect.andThen(database.query(operation, run)),
                  )
                : database.query(operation, run),
          }),
        );
      }),
    );

    await expect(packageSettings(packageName)).resolves.toMatchObject({ visibility: 'private' });
  });

  it('reports the visibility approval will keep for a later stage of the reserved name', async () => {
    const admin = await seedAdmin('stage-access-admin');
    const reviewer = await seedAdmin('stage-access-reviewer');
    const packageName = `stage-access-${crypto.randomUUID()}`;
    const first = await stage(admin, packageName);
    await runRegistry(
      testEnv,
      setPackageVisibility({ packageName, visibility: 'private', tokenId: admin.token.id }),
    );
    const second = await stage(admin, packageName, { version: '1.1.0' });

    await expect(
      runRegistry(testEnv, getStagedVersion(reviewer.token, first)),
    ).resolves.toMatchObject({ access: 'public' });
    await expect(
      runRegistry(testEnv, getStagedVersion(reviewer.token, second)),
    ).resolves.toMatchObject({ access: 'private' });
  });

  it.each(['discard', 'expiry'] as const)(
    'keeps grants, policy and visibility on %s and releases an untouched name',
    async (removal) => {
      const admin = await seedAdmin('stage-settings-admin');
      const reviewer = await seedAdmin('stage-settings-reviewer');
      const prefix = `stage-settings-${crypto.randomUUID()}`;
      const names = {
        untouched: `${prefix}-untouched`,
        member: `${prefix}-member`,
        workload: `${prefix}-workload`,
        policy: `${prefix}-policy`,
        visibility: `${prefix}-visibility`,
      };
      const stageIds = await Promise.all(
        Object.values(names).map((packageName) => stage(admin, packageName)),
      );
      await testEnv.DB.prepare(
        'INSERT INTO npm_publish_grants (id, user_id, package_name) VALUES (?, ?, ?)',
      )
        .bind(crypto.randomUUID(), admin.token.ownerUserId, names.member)
        .run();
      const workloadId = await seedOidcWorkload(testEnv, {
        provider: 'github',
        claims: { repository: `acme/${prefix}` },
        subjectOwnerId: '456',
        subjectId: prefix,
        audience: testEnv.OIDC_AUDIENCE,
      });
      const grantId = await seedOidcWorkloadGrant(testEnv, {
        workloadId,
        packageName: names.workload,
      });
      await runRegistry(
        testEnv,
        setPublishPolicy(
          names.policy,
          { publishRequiresTfa: true, automationTokenOverridesTfa: undefined },
          admin.actor,
        ),
      );
      await runRegistry(
        testEnv,
        setPackageVisibility({
          packageName: names.visibility,
          visibility: 'private',
          tokenId: admin.token.id,
        }),
      );

      if (removal === 'discard') {
        await Promise.all(
          stageIds.map((stageId) =>
            runRegistry(testEnv, deleteStagedVersion(reviewer.token, stageId, reviewer.actor)),
          ),
        );
      } else {
        await Promise.all(stageIds.map(expireStage));
        await runRegistry(testEnv, runNpmCleanup());
      }

      const staged = await testEnv.DB.prepare(
        'SELECT count(*) AS count FROM npm_staged_versions WHERE package_name IN (?, ?, ?, ?, ?)',
      )
        .bind(...Object.values(names))
        .first();
      expect(staged).toEqual({ count: 0 });
      await expect(packageSettings(names.untouched)).resolves.toBeNull();
      await expect(packageSettings(names.policy)).resolves.toMatchObject({ requiresTfa: 1 });
      await expect(packageSettings(names.visibility)).resolves.toMatchObject({
        visibility: 'private',
        pending: 0,
      });
      await expect(
        testEnv.DB.prepare(
          'SELECT count(*) AS count FROM npm_publish_grants WHERE package_name = ?',
        )
          .bind(names.member)
          .first(),
      ).resolves.toEqual({ count: 1 });
      await expect(
        testEnv.DB.prepare('SELECT id FROM npm_workload_grants WHERE package_name = ?')
          .bind(names.workload)
          .first(),
      ).resolves.toEqual({ id: grantId });
    },
  );
});

describe('restaging an expired version', () => {
  it('replaces the expired stage, its objects and its audit trail in one step', async () => {
    const admin = await seedAdmin('restage-admin');
    const reviewer = await seedAdmin('restage-reviewer');
    const packageName = `restage-${crypto.randomUUID()}`;
    const expiredId = await stage(admin, packageName);
    const otherId = await stage(admin, packageName, { version: '1.1.0' });
    await expireStage(expiredId);
    await expireStage(otherId);

    const stageId = await stage(admin, packageName);

    const rows = await testEnv.DB.prepare(
      'SELECT id FROM npm_staged_versions WHERE package_name = ? ORDER BY version',
    )
      .bind(packageName)
      .all();
    // Another expired version is left to the scheduled cleanup.
    expect(rows.results).toEqual([{ id: stageId }, { id: otherId }]);
    expect((await stagedKeys()).filter((key) => key.includes(expiredId))).toEqual([]);
    const events = await testEnv.DB.prepare(
      `SELECT actor_type, artifact_reference, payload_json FROM audit_logs
       WHERE artifact_name = ? AND event_type = 'npm.package.stage.expire'`,
    )
      .bind(packageName)
      .all<{ actor_type: string; artifact_reference: string; payload_json: string }>();
    expect(events.results).toHaveLength(1);
    expect(events.results[0]).toMatchObject({ actor_type: 'system', artifact_reference: '1.0.0' });
    expect(parseJsonRecord(events.results[0]?.payload_json)).toEqual({
      stageId: expiredId,
      ttlSeconds: STAGED_VERSION_TTL_SECONDS,
    });

    await runRegistry(testEnv, approveStagedVersion(reviewer.token, stageId, reviewer.actor));
    await expect(packageSettings(packageName)).resolves.toMatchObject({ visibility: 'public' });
  });

  it('keeps the expired stage and its objects when the new stage cannot be written', async () => {
    const admin = await seedAdmin('restage-rollback');
    const packageName = `restage-rollback-${crypto.randomUUID()}`;
    const expiredId = await stage(admin, packageName);
    await expireStage(expiredId);
    const document = publishDocument(packageName, '1.0.0');
    const error = await runRegistryFailure(
      testEnv,
      stageVersion(packageName, document, admin.token, {
        ...admin.actor,
        // The last statement of the batch violates the audit log's token reference.
        tokenId: 'token-that-does-not-exist',
      }),
    );
    expect(error).toMatchObject({ _tag: 'DatabaseError' });
    await expect(
      testEnv.DB.prepare('SELECT id FROM npm_staged_versions WHERE package_name = ?')
        .bind(packageName)
        .all()
        .then((result) => result.results),
    ).resolves.toEqual([{ id: expiredId }]);
    expect((await stagedKeys()).filter((key) => key.includes(expiredId))).toHaveLength(2);
  });
});

describe('staging security regressions', () => {
  it('blocks same-user or demoted kind=admin tokens from bypassing mfa=publish two-person approval', async () => {
    const ownerSecret = await seedToken('stage-mfa-owner');
    const ownerToken = await authenticate(ownerSecret);
    const packageName = `stage-mfa-admin-${crypto.randomUUID()}`;
    const doc1 = publishDocument(packageName, '1.0.0');
    const firstStageId = await runRegistry(
      testEnv,
      stageVersion(packageName, doc1, ownerToken, {
        tokenId: ownerToken.id,
        label: 'owner',
        ipAddress: null,
        userAgent: null,
      }),
    );
    const otherAdminSecret = await seedToken('stage-mfa-other-admin');
    const otherAdminToken = await authenticate(otherAdminSecret);
    await runRegistry(
      testEnv,
      approveStagedVersion(otherAdminToken, firstStageId, {
        tokenId: otherAdminToken.id,
        label: 'other-admin',
        ipAddress: null,
        userAgent: null,
      }),
    );
    await testEnv.DB.prepare('UPDATE npm_packages SET publish_requires_tfa = 1 WHERE name = ?')
      .bind(packageName)
      .run();

    const doc2 = publishDocument(packageName, '1.1.0');
    const stageId = await runRegistry(
      testEnv,
      stageVersion(packageName, doc2, ownerToken, {
        tokenId: ownerToken.id,
        label: 'owner',
        ipAddress: null,
        userAgent: null,
      }),
    );

    // Same user with a second kind='admin' token must be rejected.
    const sameAdminToken = {
      ...ownerToken,
      id: `tok-same-admin-${crypto.randomUUID()}`,
      kind: 'admin' as const,
    };
    const sameAdminError = await runRegistryFailure(
      testEnv,
      approveStagedVersion(sameAdminToken, stageId, {
        tokenId: sameAdminToken.id,
        label: 'same-admin',
        ipAddress: null,
        userAgent: null,
      }),
    );
    expect(sameAdminError).toMatchObject({ status: 403 });

    // Demoted former admin holding a kind='admin' token (ownerRole='member') must be rejected.
    const demotedAdminToken = {
      ...otherAdminToken,
      kind: 'admin' as const,
      ownerRole: 'member' as const,
    };
    const demotedError = await runRegistryFailure(
      testEnv,
      approveStagedVersion(demotedAdminToken, stageId, {
        tokenId: demotedAdminToken.id,
        label: 'demoted-admin',
        ipAddress: null,
        userAgent: null,
      }),
    );
    expect(demotedError).toMatchObject({ status: 403 });
  });

  it('blocks oidc_session tokens from staging a new package as public', async () => {
    const packageName = `stage-oidc-pub-${crypto.randomUUID()}`;
    const doc = publishDocument(packageName, '1.0.0');
    const oidcToken = {
      id: `tok-oidc-stage-${crypto.randomUUID()}`,
      name: 'ci-oidc',
      kind: 'oidc_session' as const,
      readonly: 0,
      canRead: 1,
      canPublish: 1,
      cidrWhitelistJson: '[]',
      ownerUserId: null,
      ownerRole: null,
      lastUsedAt: null,
    };
    const error = await runRegistryFailure(
      testEnv,
      stageVersion(packageName, doc, oidcToken, {
        tokenId: oidcToken.id,
        label: 'ci-oidc',
        ipAddress: null,
        userAgent: null,
      }),
    );
    expect(error).toMatchObject({ status: 403, reason: PUBLIC_PACKAGE_ADMIN_ONLY });
  });

  it('keeps staged placeholders private, removes them on delete/expiry, and promotes only on admin-authorized approval', async () => {
    const adminSecret = await seedToken('stage-placeholder-admin');
    const adminToken = await authenticate(adminSecret);
    const reviewerSecret = await seedToken('stage-placeholder-reviewer');
    const reviewerToken = await authenticate(reviewerSecret);

    // 1. Deleted staged public proposal removes the empty placeholder row.
    const deletedPkg = `stage-ph-del-${crypto.randomUUID()}`;
    const delDoc = publishDocument(deletedPkg, '1.0.0');
    const delStageId = await runRegistry(
      testEnv,
      stageVersion(deletedPkg, delDoc, adminToken, {
        tokenId: adminToken.id,
        label: 'admin',
        ipAddress: null,
        userAgent: null,
      }),
    );
    const placeholderBeforeDelete = await testEnv.DB.prepare(
      'SELECT visibility FROM npm_packages WHERE name = ?',
    )
      .bind(deletedPkg)
      .first<{ visibility: string }>();
    expect(placeholderBeforeDelete).toEqual({ visibility: 'private' });

    await runRegistry(
      testEnv,
      deleteStagedVersion(reviewerToken, delStageId, {
        tokenId: reviewerToken.id,
        label: 'reviewer',
        ipAddress: null,
        userAgent: null,
      }),
    );
    const placeholderAfterDelete = await testEnv.DB.prepare(
      'SELECT name FROM npm_packages WHERE name = ?',
    )
      .bind(deletedPkg)
      .first();
    expect(placeholderAfterDelete).toBeNull();

    // 2. Approved admin-staged public proposal promotes placeholder from private to public.
    const approvedPkg = `stage-ph-ok-${crypto.randomUUID()}`;
    const okDoc = publishDocument(approvedPkg, '1.0.0');
    const okStageId = await runRegistry(
      testEnv,
      stageVersion(approvedPkg, okDoc, adminToken, {
        tokenId: adminToken.id,
        label: 'admin',
        ipAddress: null,
        userAgent: null,
      }),
    );
    await runRegistry(
      testEnv,
      approveStagedVersion(reviewerToken, okStageId, {
        tokenId: reviewerToken.id,
        label: 'reviewer',
        ipAddress: null,
        userAgent: null,
      }),
    );
    const promoted = await testEnv.DB.prepare('SELECT visibility FROM npm_packages WHERE name = ?')
      .bind(approvedPkg)
      .first<{ visibility: string }>();
    expect(promoted).toEqual({ visibility: 'public' });

    // 3. Expired staged proposal removes the empty placeholder during cleanup.
    const expiredPkg = `stage-ph-exp-${crypto.randomUUID()}`;
    const expDoc = publishDocument(expiredPkg, '1.0.0');
    const expStageId = await runRegistry(
      testEnv,
      stageVersion(expiredPkg, expDoc, adminToken, {
        tokenId: adminToken.id,
        label: 'admin',
        ipAddress: null,
        userAgent: null,
      }),
    );
    const expiredAt = Math.floor(Date.now() / 1000) - STAGED_VERSION_TTL_SECONDS - 60;
    await testEnv.DB.prepare('UPDATE npm_staged_versions SET created_at = ? WHERE id = ?')
      .bind(expiredAt, expStageId)
      .run();
    await runRegistry(testEnv, runNpmCleanup());
    const placeholderAfterExpire = await testEnv.DB.prepare(
      'SELECT name FROM npm_packages WHERE name = ?',
    )
      .bind(expiredPkg)
      .first();
    expect(placeholderAfterExpire).toBeNull();
  });

  it('enforces the 30-day staging TTL on read, list, status, and approval even before cron runs', async () => {
    const adminSecret = await seedToken('stage-ttl-admin');
    const adminToken = await authenticate(adminSecret);
    const reviewerSecret = await seedToken('stage-ttl-reviewer');
    const reviewerToken = await authenticate(reviewerSecret);
    const packageName = `stage-ttl-${crypto.randomUUID()}`;
    const doc = publishDocument(packageName, '1.0.0');
    const stageId = await runRegistry(
      testEnv,
      stageVersion(packageName, doc, adminToken, {
        tokenId: adminToken.id,
        label: 'admin',
        ipAddress: null,
        userAgent: null,
      }),
    );
    const expiredAt = Math.floor(Date.now() / 1000) - STAGED_VERSION_TTL_SECONDS - 10;
    await testEnv.DB.prepare('UPDATE npm_staged_versions SET created_at = ? WHERE id = ?')
      .bind(expiredAt, stageId)
      .run();

    await expect(
      runRegistryFailure(testEnv, getStagedVersion(reviewerToken, stageId)),
    ).resolves.toMatchObject({ status: 404 });
    await expect(
      runRegistryFailure(testEnv, getStagedTarball(reviewerToken, stageId)),
    ).resolves.toMatchObject({ status: 404 });
    await expect(
      runRegistryFailure(
        testEnv,
        approveStagedVersion(reviewerToken, stageId, {
          tokenId: reviewerToken.id,
          label: 'reviewer',
          ipAddress: null,
          userAgent: null,
        }),
      ),
    ).resolves.toMatchObject({ status: 404 });
    await expect(
      runRegistryFailure(testEnv, getVersionStatus(reviewerToken, packageName, '1.0.0')),
    ).resolves.toMatchObject({ status: 404 });

    const listed = await runRegistry(
      testEnv,
      listStagedVersions(reviewerToken, { packageName, page: 0, perPage: 20 }),
    );
    expect(listed.items).toEqual([]);
    expect(listed.total).toBe(0);
  });

  it('aborts staged approval atomically when discarded or when mfa=publish is enabled concurrently before commit', async () => {
    const adminSecret = await seedToken('stage-race-admin');
    const adminToken = await authenticate(adminSecret);
    const reviewerSecret = await seedToken('stage-race-reviewer');
    const reviewerToken = await authenticate(reviewerSecret);

    // Case 1: staged row is discarded concurrently right before publish.activate runs.
    const discardPkg = `stage-race-discard-${crypto.randomUUID()}`;
    const discardDoc = publishDocument(discardPkg, '1.0.0');
    const discardStageId = await runRegistry(
      testEnv,
      stageVersion(discardPkg, discardDoc, adminToken, {
        tokenId: adminToken.id,
        label: 'admin',
        ipAddress: null,
        userAgent: null,
      }),
    );

    let discarded = false;
    const discardError = await runRegistry(
      testEnv,
      Effect.gen(function* () {
        const database = yield* Database;
        return yield* approveStagedVersion(reviewerToken, discardStageId, {
          tokenId: reviewerToken.id,
          label: 'reviewer',
          ipAddress: null,
          userAgent: null,
        }).pipe(
          Effect.provideService(Database, {
            ...database,
            query: (operation, run) =>
              operation === 'publish.activate' && !discarded
                ? Effect.gen(function* () {
                    discarded = true;
                    yield* database.query(
                      'test.discardStaged',
                      (db) => db`DELETE FROM "npm_staged_versions" WHERE "id" = ${discardStageId}`,
                    );
                    return yield* database.query(operation, run);
                  })
                : database.query(operation, run),
          }),
          Effect.flip,
        );
      }),
    );
    expect(discardError).toMatchObject({ status: 404, reason: 'staged version not found' });
    expect(
      await testEnv.DB.prepare('SELECT version FROM npm_package_versions WHERE package_name = ?')
        .bind(discardPkg)
        .first(),
    ).toBeNull();
    expect(
      await testEnv.DB.prepare(
        "SELECT id FROM audit_logs WHERE event_type = 'npm.package.stage.approve' AND artifact_name = ?",
      )
        .bind(discardPkg)
        .first(),
    ).toBeNull();

    // Case 2: mfa=publish is enabled concurrently right before publish.activate for a non-admin approver.
    const policyPkg = `stage-race-policy-${crypto.randomUUID()}`;
    const v1Doc = publishDocument(policyPkg, '1.0.0');
    const v1StageId = await runRegistry(
      testEnv,
      stageVersion(policyPkg, v1Doc, adminToken, {
        tokenId: adminToken.id,
        label: 'admin',
        ipAddress: null,
        userAgent: null,
      }),
    );
    await runRegistry(
      testEnv,
      approveStagedVersion(reviewerToken, v1StageId, {
        tokenId: reviewerToken.id,
        label: 'reviewer',
        ipAddress: null,
        userAgent: null,
      }),
    );

    const memberSecret = await seedToken('stage-race-member', {
      kind: 'automation',
      ownerRole: 'member',
      scopes: [['publish', policyPkg]],
    });
    const memberToken = await authenticate(memberSecret);
    await testEnv.DB.prepare(
      'INSERT INTO npm_publish_grants (id, user_id, package_name) VALUES (?, ?, ?)',
    )
      .bind(
        `pg_${crypto.randomUUID().replaceAll('-', '').slice(0, 21)}`,
        memberToken.ownerUserId,
        policyPkg,
      )
      .run();
    const v2Doc = publishDocument(policyPkg, '1.1.0');
    const v2StageId = await runRegistry(
      testEnv,
      stageVersion(policyPkg, v2Doc, adminToken, {
        tokenId: adminToken.id,
        label: 'admin',
        ipAddress: null,
        userAgent: null,
      }),
    );

    let policyEnabled = false;
    const policyError = await runRegistry(
      testEnv,
      Effect.gen(function* () {
        const database = yield* Database;
        return yield* approveStagedVersion(memberToken, v2StageId, {
          tokenId: memberToken.id,
          label: 'member',
          ipAddress: null,
          userAgent: null,
        }).pipe(
          Effect.provideService(Database, {
            ...database,
            query: (operation, run) =>
              operation === 'publish.activate' && !policyEnabled
                ? Effect.gen(function* () {
                    policyEnabled = true;
                    yield* database.query(
                      'test.enableMfa',
                      (db) =>
                        db`UPDATE "npm_packages" SET "publish_requires_tfa" = ${1} WHERE "name" = ${policyPkg}`,
                    );
                    return yield* database.query(operation, run);
                  })
                : database.query(operation, run),
          }),
          Effect.flip,
        );
      }),
    );
    expect(policyError).toMatchObject({ status: 403 });
    expect(
      await testEnv.DB.prepare(
        'SELECT version FROM npm_package_versions WHERE package_name = ? AND version = ?',
      )
        .bind(policyPkg, '1.1.0')
        .first(),
    ).toBeNull();
    expect(
      await testEnv.DB.prepare('SELECT id FROM npm_staged_versions WHERE id = ?')
        .bind(v2StageId)
        .first(),
    ).toEqual({ id: v2StageId });
  });
});

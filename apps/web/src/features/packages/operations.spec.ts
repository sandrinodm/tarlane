import type { RegistryManagementFixture } from '@/test/test-utils.ts';

import { getPackageDetailHandler } from '@/features/packages/detail/operations.server.ts';
import {
  layerTestObjectStorage,
  makeTestR2Object,
  makeTestR2ObjectBody,
  runTest,
  runTestUnmapped,
} from '@/test/runtime.ts';
import {
  createRegistryManagementFixture,
  seedPackageVersion,
  seedRegistryPackage,
  seedRegistryUser,
  seedRows,
} from '@/test/test-utils.ts';
import * as schema from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { reindexNpmPackage } from '@tarlane/npm/registry';
import { StorageError } from '@tarlane/storage';
import { Effect, Schema } from 'effect';
import { SqlError, UnknownError } from 'effect/sql/SqlError';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import {
  deleteDistTagHandler,
  deprecatePackageVersionHandler,
  finishPackageYankHandler,
  purgePackageHandler,
  setDistTagHandler,
  setPackageVisibilityHandler,
  yankPackageVersionHandler,
} from './operations.server.ts';

const parseJsonObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const YankAuditPayload = Schema.Struct({
  reason: Schema.optional(Schema.String),
  yankedVersions: Schema.optional(Schema.Array(Schema.String)),
  quarantinedR2Keys: Schema.optional(Schema.Array(Schema.String)),
  quarantine: Schema.optional(Schema.String),
  quarantineFailed: Schema.optional(
    Schema.Array(Schema.Struct({ r2Key: Schema.String, reason: Schema.String })),
  ),
});
const parseYankAuditPayload = Schema.decodeUnknownSync(Schema.fromJsonString(YankAuditPayload));

type BucketGet = (key: string) => Promise<R2ObjectBody | null>;
type BucketHead = (key: string) => Promise<R2Object | null>;
type BucketPut = (
  key: string,
  value: Parameters<R2Bucket['put']>[1],
  options?: R2PutOptions,
) => Promise<R2Object>;
type BucketDelete = (keys: string | Array<string>) => Promise<void>;

type TestBucketSpies = {
  delete: ReturnType<typeof vi.fn<BucketDelete>>;
  get: ReturnType<typeof vi.fn<BucketGet>>;
  head: ReturnType<typeof vi.fn<BucketHead>>;
  put: ReturnType<typeof vi.fn<BucketPut>>;
};

type PutHook = {
  current: (key: string) => Promise<void> | void;
};

async function bodyToText(body: Parameters<R2Bucket['put']>[1]): Promise<string> {
  if (body === null) {
    return '';
  }

  if (typeof body === 'string') {
    return body;
  }

  if (body instanceof Blob) {
    return body.text();
  }

  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    return new TextDecoder().decode(body);
  }

  return new Response(body).text();
}

function makeDefaultBucketSpies(): TestBucketSpies {
  return {
    delete: vi.fn<BucketDelete>(async () => undefined),
    get: vi.fn<BucketGet>(async () => null),
    head: vi.fn<BucketHead>(async () => null),
    put: vi.fn<BucketPut>(async (key) => makeTestR2Object(key)),
  };
}

/**
 * A bucket that holds objects in memory and can fail the next put for a key.
 */
function memoryBucket(objects: Record<string, string>) {
  const store = new Map(Object.entries(objects));
  const failPutFor = new Set<string>();
  const onPut: PutHook = {
    current: () => undefined,
  };
  const bucket: TestBucketSpies = {
    get: vi.fn<BucketGet>(async (key) => {
      const body = store.get(key);
      return body === undefined
        ? null
        : makeTestR2ObjectBody(key, body, 'application/octet-stream');
    }),
    head: vi.fn<BucketHead>(async (key) => (store.has(key) ? makeTestR2Object(key) : null)),
    put: vi.fn<BucketPut>(async (key, body) => {
      await onPut.current(key);
      if ([...failPutFor].some((fragment) => key.includes(fragment))) {
        throw new Error('R2 unavailable');
      }

      const text = await bodyToText(body);
      store.set(key, text);
      return makeTestR2Object(key, text.length);
    }),
    delete: vi.fn<BucketDelete>(async (keys) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        store.delete(key);
      }
    }),
  };
  return { bucket, store, failPutFor, onPut };
}

function spyFailOnBatch(db: RegistryManagementFixture['db'], sqlPattern: RegExp) {
  const original = db.batch.bind(db);
  return vi.spyOn(db, 'batch').mockImplementation((statements) => {
    if (
      statements.some((statement) => sqlPattern.test(statement.compile()[0].replaceAll('"', '')))
    ) {
      return Effect.fail(
        new SqlError({
          reason: new UnknownError({ cause: new Error('forced purge batch failure') }),
        }),
      );
    }

    return original(statements);
  });
}

/**
 * Runs a concurrent state change before the first real SQLite batch.
 */
function spyBeforeBatch(db: RegistryManagementFixture['db'], beforeBatch: () => Promise<void>) {
  const original = db.batch.bind(db);
  let pending = true;
  return vi.spyOn(db, 'batch').mockImplementation((statements) => {
    if (pending) {
      pending = false;
      return Effect.andThen(Effect.promise(beforeBatch), original(statements));
    }

    return original(statements);
  });
}

const serverFunctionMocks = {
  user: {
    id: 'operator-a',
    email: 'admin@example.com',
    displayName: null,
    role: 'admin' as 'admin' | 'member',
  },
};

describe('npm package functions', () => {
  let fixture: RegistryManagementFixture;
  let bucket: TestBucketSpies;

  /**
   * Runs a handler as the signed-in user against the current mocks.
   */
  const runWith = <A>(runner: typeof runTest, effect: Parameters<typeof runTest<A>>[0]) =>
    runner(effect, {
      db: fixture.db,
      user: { ...serverFunctionMocks.user },
      storage: layerTestObjectStorage({
        get: (key) =>
          Effect.tryPromise({
            try: () => bucket.get(key),
            catch: (cause) => new StorageError({ operation: 'get', key, cause }),
          }),
        head: (key) =>
          Effect.tryPromise({
            try: () => bucket.head(key),
            catch: (cause) => new StorageError({ operation: 'head', key, cause }),
          }),
        put: (key, value, options) =>
          Effect.tryPromise({
            try: () => bucket.put(key, value, options),
            catch: (cause) => new StorageError({ operation: 'put', key, cause }),
          }),
        delete: (keys) =>
          Effect.tryPromise({
            try: () => bucket.delete(keys),
            catch: (cause) =>
              new StorageError({
                operation: 'delete',
                key: Array.isArray(keys) ? keys.join(',') : keys,
                cause,
              }),
          }),
      }),
    });
  const run = <A>(effect: Parameters<typeof runTest<A>>[0]) => runWith<A>(runTest, effect);
  const setPackageVisibility = (input: { data: unknown }) =>
    run(setPackageVisibilityHandler(input.data));
  const setDistTag = (input: { data: unknown }) => run(setDistTagHandler(input.data));
  const deleteDistTag = (input: { data: unknown }) => run(deleteDistTagHandler(input.data));
  const deprecatePackageVersion = (input: { data: unknown }) =>
    run(deprecatePackageVersionHandler(input.data));
  const yankPackageVersion = (input: { data: unknown }) =>
    run(yankPackageVersionHandler(input.data));
  const finishPackageYank = (input: { data: unknown }) => run(finishPackageYankHandler(input.data));
  const purgePackage = (input: { data: unknown }) => run(purgePackageHandler(input.data));
  const getPackageDetail = (input: { data: unknown }) => run(getPackageDetailHandler(input.data));
  const widgetVersions = async () =>
    (await getPackageDetail({ data: { packageName: '@acme/widget' } }))?.operation.versions;
  // The cause of a forced failure, not the generic text the browser sees.
  const yankPackageVersionUnmapped = (input: { data: unknown }) =>
    runWith(runTestUnmapped, yankPackageVersionHandler(input.data));
  // The cause of a forced failure, not the generic text the browser sees.
  const purgePackageUnmapped = (input: { data: unknown }) =>
    runWith(runTestUnmapped, purgePackageHandler(input.data));

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    bucket = makeDefaultBucketSpies();
    await seedRegistryUser(fixture.db, serverFunctionMocks.user);
    await seedRegistryPackage(fixture.db);
  });

  afterEach(() => {
    fixture.close();
    serverFunctionMocks.user.id = 'operator-a';
    serverFunctionMocks.user.role = 'admin';
  });

  it('retries a stale index write when latest changes after the search read', async () => {
    const packageName = '@acme/widget';
    await seedPackageVersion(fixture.db, '1.0.0');
    await seedPackageVersion(fixture.db, '2.0.0');
    await setDistTag({ data: { packageName, tag: 'latest', version: '2.0.0' } });
    spyBeforeBatch(fixture.db, async () => {
      await setDistTag({ data: { packageName, tag: 'latest', version: '1.0.0' } });
    });

    await runSql(reindexNpmPackage(fixture.db, packageName));
    const tokens = await runSql(
      Sql.readRows(schema.searchTokens, fixture.db`SELECT * FROM npm_search_tokens`),
    );
    expect(new Set(tokens.map((token) => token.version))).toEqual(new Set(['1.0.0']));
  });

  it.each(['yank', 'purge'] as const)(
    'aborts a dashboard %s if latest changes before the batch commits',
    async (operation) => {
      const packageName = '@acme/widget';
      await seedPackageVersion(fixture.db, '1.0.0');
      await seedPackageVersion(fixture.db, '2.0.0');
      await setDistTag({ data: { packageName, tag: 'latest', version: '2.0.0' } });
      spyBeforeBatch(fixture.db, async () => {
        await setDistTag({ data: { packageName, tag: 'latest', version: '1.0.0' } });
      });

      const mutate = operation === 'yank' ? yankPackageVersion : purgePackage;
      await expect(
        mutate({ data: { packageName, version: '2.0.0', reason: 'test removal' } }),
      ).rejects.toThrow('The package changed. Refresh and try again.');
      const version = await runSql(
        Sql.readFirst(
          schema.packageVersions,
          fixture.db`SELECT * FROM npm_package_versions WHERE version = '2.0.0'`,
        ),
      );
      expect(version?.status).toBe('active');
      expect(bucket.delete).not.toHaveBeenCalled();
    },
  );

  it.each(['yank', 'purge'] as const)(
    'reindexes the surviving version after dashboard %s',
    async (operation) => {
      await seedPackageVersion(fixture.db, '1.0.0');
      await seedPackageVersion(fixture.db, '2.0.0');
      await runSql(
        fixture.db`UPDATE "npm_packages" SET "description" = ${'newdescription'}, "keywords_json" = ${'["newkeyword"]'}`,
      );
      await runSql(fixture.db`UPDATE "npm_package_versions" SET "manifest_json" = ${JSON.stringify({
        name: '@acme/widget',
        version: '1.0.0',
        description: 'olddescription',
        keywords: ['oldkeyword'],
      })}
WHERE "npm_package_versions"."version" = ${'1.0.0'}`);
      await runSql(fixture.db`UPDATE "npm_package_versions" SET "manifest_json" = ${JSON.stringify({
        name: '@acme/widget',
        version: '2.0.0',
        description: 'newdescription',
        keywords: ['newkeyword'],
      })}
WHERE "npm_package_versions"."version" = ${'2.0.0'}`);
      await setDistTag({ data: { packageName: '@acme/widget', tag: 'latest', version: '2.0.0' } });
      const mutate = operation === 'yank' ? yankPackageVersion : purgePackage;
      await mutate({
        data: { packageName: '@acme/widget', version: '2.0.0', reason: 'test removal' },
      });
      const updated = await runSql(
        Sql.readFirst(schema.packages, fixture.db`SELECT * FROM npm_packages`),
      );
      expect(updated).toMatchObject({
        latestVersion: '1.0.0',
        description: 'olddescription',
        keywordsJson: '["oldkeyword"]',
      });
      const tokens = await runSql(
        Sql.readRows(
          schema.searchTokens,
          fixture.db`SELECT *
FROM "npm_search_tokens"`,
        ),
      );
      expect(tokens.length).toBeGreaterThan(0);
      expect(new Set(tokens.map((row) => row.version))).toEqual(new Set(['1.0.0']));
      expect(tokens.some((row) => row.token === 'widget')).toBe(true);
      expect(tokens.some((row) => row.token === 'oldkeyword')).toBe(true);
      expect(tokens.some((row) => row.token === 'olddescription')).toBe(true);
      expect(
        tokens.some((row) => row.token === 'newkeyword' || row.token === 'newdescription'),
      ).toBe(false);
    },
  );

  it('re-points latest at the newest remaining version when yanking the latest version', async () => {
    await Promise.all(
      ['1.0.0', '2.0.0', '10.0.0', '3.0.0'].map((version) =>
        seedPackageVersion(fixture.db, version),
      ),
    );

    await setDistTag({ data: { packageName: '@acme/widget', tag: 'latest', version: '3.0.0' } });

    await yankPackageVersion({
      data: { packageName: '@acme/widget', version: '3.0.0', reason: 'bad release' },
    });

    const latest = await runSql(
      Sql.readFirst(
        schema.distTags,
        fixture.db`SELECT *
FROM "npm_dist_tags"
WHERE "npm_dist_tags"."tag" = ${'latest'}`,
      ),
    );
    expect(latest?.version).toBe('10.0.0');
    expect(
      (
        await runSql(
          Sql.readFirst(
            schema.packages,
            fixture.db`SELECT *
FROM "npm_packages"`,
          ),
        )
      )?.latestVersion,
    ).toBe('10.0.0');
  });

  it('records hook events for dashboard dist-tag, deprecate, and yank mutations', async () => {
    await seedPackageVersion(fixture.db, '1.0.0');
    await seedPackageVersion(fixture.db, '2.0.0');
    const events = async () =>
      (
        await runSql(
          Sql.readRows(
            schema.packageChanges,
            fixture.db`SELECT *
FROM "npm_package_changes"
ORDER BY "npm_package_changes"."seq"`,
          ),
        )
      )
        .slice(1)
        .map((row) => [row.changeEvent, row.changeJson]);

    await setDistTag({ data: { packageName: '@acme/widget', tag: 'beta', version: '2.0.0' } });
    await yankPackageVersion({
      data: { packageName: '@acme/widget', version: '1.0.0', reason: 'old' },
    });

    expect((await events()).slice(-2)).toEqual([
      ['package:dist-tag', '{"dist-tag":"beta","version":"2.0.0"}'],
      ['package:unpublish', '{"version":"1.0.0"}'],
    ]);
  });

  it('leaves latest untouched when yanking another version and clears it when none remain', async () => {
    await seedPackageVersion(fixture.db, '1.0.0');
    await seedPackageVersion(fixture.db, '2.0.0');
    await setDistTag({ data: { packageName: '@acme/widget', tag: 'latest', version: '2.0.0' } });

    await yankPackageVersion({
      data: { packageName: '@acme/widget', version: '1.0.0', reason: 'old' },
    });
    expect(
      (
        await runSql(
          Sql.readFirst(
            schema.packages,
            fixture.db`SELECT *
FROM "npm_packages"`,
          ),
        )
      )?.latestVersion,
    ).toBe('2.0.0');

    await yankPackageVersion({
      data: { packageName: '@acme/widget', version: '2.0.0', reason: 'last' },
    });
    expect(
      await runSql(
        Sql.readRows(
          schema.distTags,
          fixture.db`SELECT *
FROM "npm_dist_tags"`,
        ),
      ),
    ).toEqual([]);
    expect(
      (
        await runSql(
          Sql.readFirst(
            schema.packages,
            fixture.db`SELECT *
FROM "npm_packages"`,
          ),
        )
      )?.latestVersion,
    ).toBeNull();
  });

  it('updates the latest summary and search index when a dist-tag changes', async () => {
    await seedPackageVersion(fixture.db, '1.0.0');
    await seedPackageVersion(fixture.db, '2.0.0');
    await runSql(fixture.db`UPDATE "npm_package_versions" SET "activated_at" = ${200}
WHERE "npm_package_versions"."version" = ${'2.0.0'}`);
    await runSql(fixture.db`UPDATE "npm_package_versions" SET "manifest_json" = ${JSON.stringify({
      name: '@acme/widget',
      version: '1.0.0',
      description: 'selected release summary',
      homepage: 'https://example.com/widget',
      keywords: ['selected', 'release'],
    })}
WHERE "npm_package_versions"."version" = ${'1.0.0'}`);
    await setDistTag({ data: { packageName: '@acme/widget', tag: 'latest', version: '1.0.0' } });
    expect(
      new Set(
        (
          await runSql(
            Sql.readRows(
              schema.searchTokens,
              fixture.db`SELECT *
FROM "npm_search_tokens"`,
            ),
          )
        ).map((row) => row.version),
      ),
    ).toEqual(new Set(['1.0.0']));
    expect(
      await runSql(
        Sql.readFirst(
          schema.packages,
          fixture.db`SELECT *
FROM "npm_packages"`,
        ),
      ),
    ).toMatchObject({
      latestVersion: '1.0.0',
      description: 'selected release summary',
      homepage: 'https://example.com/widget',
      keywordsJson: '["selected","release"]',
    });
    expect(
      await runSql(
        Sql.readFirst(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"
WHERE "audit_logs"."event_type" = ${'npm.package.dist_tag.set'}`,
        ),
      ),
    ).toMatchObject({
      actorType: 'user',
      artifactReference: '1.0.0',
    });
    await expect(
      deleteDistTag({ data: { packageName: '@acme/widget', tag: 'latest' } }),
    ).rejects.toThrow('The latest dist-tag cannot be removed.');
    await setDistTag({ data: { packageName: '@acme/widget', tag: 'beta', version: '2.0.0' } });
    await deleteDistTag({ data: { packageName: '@acme/widget', tag: 'beta' } });
    expect(
      await runSql(
        Sql.readFirst(
          schema.packages,
          fixture.db`SELECT *
FROM "npm_packages"`,
        ),
      ),
    ).toMatchObject({
      latestVersion: '1.0.0',
      description: 'selected release summary',
      homepage: 'https://example.com/widget',
      keywordsJson: '["selected","release"]',
    });
  });

  it('refuses a latest tag move when its version is yanked during planning', async () => {
    await seedPackageVersion(fixture.db, '1.0.0');
    await seedPackageVersion(fixture.db, '2.0.0');
    await setDistTag({ data: { packageName: '@acme/widget', tag: 'latest', version: '1.0.0' } });
    spyBeforeBatch(fixture.db, async () => {
      await runSql(fixture.db`UPDATE "npm_package_versions" SET "status" = ${'yanked'}
WHERE "npm_package_versions"."version" = ${'2.0.0'}`);
    });

    await expect(
      setDistTag({ data: { packageName: '@acme/widget', tag: 'latest', version: '2.0.0' } }),
    ).rejects.toThrow('Active version not found');
    expect(
      await runSql(
        Sql.readFirst(
          schema.distTags,
          fixture.db`SELECT *
FROM "npm_dist_tags"`,
        ),
      ),
    ).toMatchObject({
      tag: 'latest',
      version: '1.0.0',
    });
    const events = await runSql(
      Sql.readRows(
        schema.auditLogs,
        fixture.db`SELECT *
FROM "audit_logs"
WHERE "audit_logs"."event_type" = ${'npm.package.dist_tag.set'}`,
      ),
    );
    expect(events.map((event) => event.artifactReference)).toEqual(['1.0.0']);
  });

  it('refuses package changes from members', async () => {
    await seedPackageVersion(fixture.db, '1.2.3');
    serverFunctionMocks.user.role = 'member';

    await expect(
      setPackageVisibility({ data: { packageName: '@acme/widget', visibility: 'public' } }),
    ).rejects.toThrow('This action requires an administrator');
    await expect(
      purgePackage({ data: { packageName: '@acme/widget', version: '1.2.3', reason: 'cleanup' } }),
    ).rejects.toThrow('This action requires an administrator');
    expect(
      (
        await runSql(
          Sql.readFirst(
            schema.packages,
            fixture.db`SELECT *
FROM "npm_packages"`,
          ),
        )
      )?.visibility,
    ).toBe('private');
  });

  describe('package roles', () => {
    beforeEach(async () => {
      await runSql(
        fixture.db`INSERT INTO "npm_organizations" ${fixture.db.insert({
          id: 'org-acme',
          slug: 'acme',
          scope: '@acme',
          displayName: 'Acme',
          createdAt: 100,
          updatedAt: 100,
        })}`,
      );
      await Promise.all(
        ['maint', 'owner', 'org-owner', 'other'].map((id) =>
          seedRegistryUser(fixture.db, { id, email: `${id}@example.com`, role: 'member' }),
        ),
      );

      await runSql(
        fixture.db.batch(
          [
            { id: 'g1', userId: 'maint', packageName: '@acme/widget', role: 'maintainer' },
            { id: 'g2', userId: 'owner', packageName: '@acme/widget', role: 'owner' },
            { id: 'g3', userId: 'org-owner', organizationId: 'org-acme', role: 'owner' },
          ].map(
            (record) => fixture.db`INSERT INTO "npm_publish_grants" ${fixture.db.insert(record)}`,
          ),
        ),
      );
      await seedPackageVersion(fixture.db, '1.0.0');
      await seedPackageVersion(fixture.db, '2.0.0');
      serverFunctionMocks.user.role = 'member';
    });

    it.each(['maint', 'owner', 'org-owner'])(
      'lets %s set and delete dist-tags, deprecate, yank, and make the package private',
      async (userId) => {
        serverFunctionMocks.user.id = userId;
        await runSql(fixture.db`UPDATE "npm_packages" SET "visibility" = ${'public'}`);

        await setDistTag({ data: { packageName: '@acme/widget', tag: 'beta', version: '2.0.0' } });
        await deleteDistTag({ data: { packageName: '@acme/widget', tag: 'beta' } });
        await deprecatePackageVersion({
          data: { packageName: '@acme/widget', version: '1.0.0', message: 'old' },
        });
        await setPackageVisibility({
          data: { packageName: '@acme/widget', visibility: 'private' },
        });
        await yankPackageVersion({
          data: { packageName: '@acme/widget', version: '2.0.0', reason: 'bad build' },
        });

        expect(
          (
            await runSql(
              Sql.readFirst(
                schema.packages,
                fixture.db`SELECT *
FROM "npm_packages"`,
              ),
            )
          )?.visibility,
        ).toBe('private');
        const yanked = await runSql(
          Sql.first(
            { status: schema.packageVersions.fields.status },
            fixture.db`SELECT "npm_package_versions"."status"
FROM "npm_package_versions"
WHERE "npm_package_versions"."version" = ${'2.0.0'}`,
          ),
        );
        expect(yanked?.status).toBe('yanked');
        const audit = await runSql(
          Sql.readRows(
            schema.auditLogs,
            fixture.db`SELECT *
FROM "audit_logs"`,
          ),
        );
        expect(audit.every((event) => event.actorUserId === userId)).toBe(true);
        expect(audit).toHaveLength(5);
      },
    );

    it.each(['maint', 'owner', 'org-owner'])(
      'keeps purge and making public administrator-only for %s',
      async (userId) => {
        serverFunctionMocks.user.id = userId;

        await expect(
          purgePackage({
            data: { packageName: '@acme/widget', version: '1.0.0', reason: 'cleanup' },
          }),
        ).rejects.toThrow('This action requires an administrator');
        await expect(
          setPackageVisibility({ data: { packageName: '@acme/widget', visibility: 'public' } }),
        ).rejects.toThrow('This action requires an administrator');
        expect(
          (
            await runSql(
              Sql.readRows(
                schema.packageVersions,
                fixture.db`SELECT *
FROM "npm_package_versions"`,
              ),
            )
          ).length,
        ).toBe(2);
      },
    );

    it('denies members without a role on the package every package change', async () => {
      serverFunctionMocks.user.id = 'other';

      await expect(
        setDistTag({ data: { packageName: '@acme/widget', tag: 'beta', version: '2.0.0' } }),
      ).rejects.toThrow('maintainer of this package');
      await expect(
        deleteDistTag({ data: { packageName: '@acme/widget', tag: 'latest' } }),
      ).rejects.toThrow('maintainer of this package');
      await expect(
        deprecatePackageVersion({
          data: { packageName: '@acme/widget', version: '1.0.0', message: 'old' },
        }),
      ).rejects.toThrow('maintainer of this package');
      await expect(
        yankPackageVersion({
          data: { packageName: '@acme/widget', version: '1.0.0', reason: 'bad' },
        }),
      ).rejects.toThrow('maintainer of this package');
      await expect(
        setPackageVisibility({ data: { packageName: '@acme/widget', visibility: 'private' } }),
      ).rejects.toThrow('maintainer of this package');
    });
  });

  it('gives a package a new revision only when its visibility changes', async () => {
    await seedPackageVersion(fixture.db, '1.2.3');
    /**
     * Reads the revision that the registry's change feed follows.
     */
    const revision = async () =>
      (
        await runSql(
          Sql.first(
            { metadataRev: schema.packages.fields.metadataRev },
            fixture.db`SELECT "metadata_rev" AS "metadataRev" FROM "npm_packages"`,
          ),
        )
      )?.metadataRev;
    const seeded = await revision();
    await setPackageVisibility({ data: { packageName: '@acme/widget', visibility: 'public' } });
    const changed = await revision();
    expect(changed).not.toBe(seeded);
    expect(Number.parseInt(changed ?? '', 10)).toBe(Number.parseInt(seeded ?? '', 10) + 1);
    await setPackageVisibility({ data: { packageName: '@acme/widget', visibility: 'public' } });
    expect(await revision()).toBe(changed);
  });

  it('writes canonical npm package event names for dashboard package mutations', async () => {
    await seedPackageVersion(fixture.db, '1.2.3');

    await setPackageVisibility({ data: { packageName: '@acme/widget', visibility: 'public' } });
    await setDistTag({ data: { packageName: '@acme/widget', tag: 'beta', version: '1.2.3' } });
    await deleteDistTag({ data: { packageName: '@acme/widget', tag: 'beta' } });

    const eventTypes = await runSql(
      Sql.rows(
        { eventType: schema.auditLogs.fields.eventType },
        fixture.db`SELECT "audit_logs"."event_type" AS "eventType"
FROM "audit_logs"`,
      ),
    );
    expect(eventTypes.map((event) => event.eventType).toSorted()).toEqual([
      'npm.package.dist_tag.delete',
      'npm.package.dist_tag.set',
      'npm.package.visibility.changed',
    ]);
  });

  it('sets package version deprecation metadata from the dashboard', async () => {
    await seedPackageVersion(fixture.db, '1.0.0');

    await deprecatePackageVersion({
      data: { packageName: '@acme/widget', version: '1.0.0', message: 'Use 2.x' },
    });

    const version = await runSql(
      Sql.readFirst(
        schema.packageVersions,
        fixture.db`SELECT *
FROM "npm_package_versions" LIMIT ${1}`,
      ),
    );
    const packageRow = await runSql(
      Sql.readFirst(
        schema.packages,
        fixture.db`SELECT *
FROM "npm_packages" LIMIT ${1}`,
      ),
    );
    const audit = await runSql(
      Sql.readFirst(
        schema.auditLogs,
        fixture.db`SELECT *
FROM "audit_logs" LIMIT ${1}`,
      ),
    );

    expect(version?.deprecated).toBe('Use 2.x');
    expect(parseJsonObject(version?.manifestJson ?? '{}')).toMatchObject({
      deprecated: 'Use 2.x',
    });
    expect(parseJsonObject(version?.abbreviatedManifestJson ?? '{}')).toMatchObject({
      deprecated: 'Use 2.x',
    });
    expect(packageRow?.metadataRev).not.toBe('0-0000000000000000');
    expect(audit?.id).toMatch(/^evt_[A-Za-z0-9]{21}$/);
    expect(audit).toMatchObject({
      eventType: 'npm.package.deprecate',
      actorLabel: 'admin@example.com',
      artifactName: '@acme/widget',
      artifactReference: '1.0.0',
    });
  });

  it('clears package version deprecation metadata from the dashboard', async () => {
    await seedPackageVersion(fixture.db, '1.0.0', 'temporary');

    await deprecatePackageVersion({
      data: { packageName: '@acme/widget', version: '1.0.0', message: '' },
    });

    const version = await runSql(
      Sql.readFirst(
        schema.packageVersions,
        fixture.db`SELECT *
FROM "npm_package_versions" LIMIT ${1}`,
      ),
    );
    expect(version?.deprecated).toBeNull();
    expect(parseJsonObject(version?.manifestJson ?? '{}')).not.toHaveProperty('deprecated');
    expect(parseJsonObject(version?.abbreviatedManifestJson ?? '{}')).not.toHaveProperty(
      'deprecated',
    );
  });

  it('does not leave active versions without attachments when purge metadata fails', async () => {
    await seedPackageVersion(fixture.db, '1.0.0');
    await runSql(
      fixture.db`INSERT INTO "npm_attachments" ${fixture.db.insert({
        id: 'att_widget_100',
        packageName: '@acme/widget',
        version: '1.0.0',
        kind: 'tarball',
        attachmentName: 'widget-1.0.0.tgz',
        contentType: 'application/octet-stream',
        r2Key: 'packages/widget-1.0.0.tgz',
        length: 12,
        sha1: '0123456789abcdef0123456789abcdef01234567',
        sha512Integrity: 'sha512-test',
        createdAt: 100,
      })}`,
    );
    spyFailOnBatch(fixture.db, /DELETE FROM npm_attachments/i);

    await expect(
      purgePackageUnmapped({
        data: {
          packageName: '@acme/widget',
          version: '1.0.0',
          reason: 'forced batch failure',
        },
      }),
    ).rejects.toThrow('forced purge batch failure');

    const version = await runSql(
      Sql.readFirst(
        schema.packageVersions,
        fixture.db`SELECT *
FROM "npm_package_versions"
WHERE "npm_package_versions"."package_name" = ${'@acme/widget'} LIMIT ${1}`,
      ),
    );
    const attachment = await runSql(
      Sql.readFirst(
        schema.attachments,
        fixture.db`SELECT *
FROM "npm_attachments"
WHERE "npm_attachments"."package_name" = ${'@acme/widget'} LIMIT ${1}`,
      ),
    );
    expect(version?.status).toBe('active');
    expect(attachment).toBeDefined();
  });

  it('returns and audits R2 deletion failures from package purge', async () => {
    await seedPackageVersion(fixture.db, '1.0.0');
    await runSql(fixture.db`UPDATE "npm_package_versions" SET "readme_r2_key" = ${'packages/widget-1.0.0-readme.md'}, "readme_filename" = ${'README.md'}, "readme_content_type" = ${'text/markdown'}, "readme_length" = ${128}
WHERE "npm_package_versions"."version" = ${'1.0.0'}`);
    await runSql(
      fixture.db`INSERT INTO "npm_attachments" ${fixture.db.insert({
        id: 'att_widget_100',
        packageName: '@acme/widget',
        version: '1.0.0',
        kind: 'tarball',
        attachmentName: 'widget-1.0.0.tgz',
        contentType: 'application/octet-stream',
        r2Key: 'packages/widget-1.0.0.tgz',
        length: 12,
        sha1: '0123456789abcdef0123456789abcdef01234567',
        sha512Integrity: 'sha512-test',
        createdAt: 100,
      })}`,
    );
    bucket = {
      delete: vi.fn<BucketDelete>(async (r2Key) => {
        if (r2Key === 'packages/widget-1.0.0-readme.md') {
          throw new Error('readme delete unavailable');
        }
      }),
      get: vi.fn<BucketGet>(async () => null),
      head: vi.fn<BucketHead>(async () => null),
      put: vi.fn<BucketPut>(async (key) => makeTestR2Object(key)),
    };

    const result = await purgePackage({
      data: {
        packageName: '@acme/widget',
        version: '1.0.0',
        reason: 'security response',
      },
    });

    const audit = await runSql(
      Sql.readFirst(
        schema.auditLogs,
        fixture.db`SELECT *
FROM "audit_logs" LIMIT ${1}`,
      ),
    );
    const payload = parseJsonObject(audit?.payloadJson ?? '{}');

    expect(result).toEqual({
      ok: true,
      r2Deleted: ['packages/widget-1.0.0.tgz'],
      r2DeleteFailed: [
        { r2Key: 'packages/widget-1.0.0-readme.md', reason: 'ObjectStorage.delete' },
      ],
      r2DeletedCount: 1,
      r2DeleteFailedCount: 1,
    });
    expect(payload).toMatchObject({
      r2Keys: ['packages/widget-1.0.0.tgz', 'packages/widget-1.0.0-readme.md'],
      r2Deleted: ['packages/widget-1.0.0.tgz'],
      r2DeleteFailed: [
        { r2Key: 'packages/widget-1.0.0-readme.md', reason: 'ObjectStorage.delete' },
      ],
    });
    expect(audit?.payloadJson).not.toContain('readme delete unavailable');
    expect(bucket.delete).toHaveBeenCalledWith('packages/widget-1.0.0.tgz');
    expect(bucket.delete).toHaveBeenCalledWith('packages/widget-1.0.0-readme.md');
  });

  it('purges a package reserved only by a staged version, with its staged objects', async () => {
    await runSql(
      fixture.db`INSERT INTO "npm_staged_versions" ${fixture.db.insert({
        id: 'stg_widget_100',
        packageName: '@acme/widget',
        version: '1.0.0',
        tag: 'latest',
        access: 'private',
        shasum: '0123456789abcdef0123456789abcdef01234567',
        documentR2Key: '_staged/stg_widget_100/document.json',
        tarballR2Key: '_staged/stg_widget_100/widget-1.0.0.tgz',
        actorType: 'user',
      })}`,
    );

    const result = await purgePackage({
      data: { packageName: '@acme/widget', version: '', reason: 'abandoned staging' },
    });
    expect(result).toMatchObject({
      ok: true,
      r2Deleted: [
        '_staged/stg_widget_100/document.json',
        '_staged/stg_widget_100/widget-1.0.0.tgz',
      ],
    });
    await expect(
      runSql(
        Sql.readRows(
          schema.stagedVersions,
          fixture.db`SELECT *
FROM "npm_staged_versions"`,
        ),
      ),
    ).resolves.toEqual([]);
    await expect(
      runSql(
        Sql.readRows(
          schema.packages,
          fixture.db`SELECT *
FROM "npm_packages"`,
        ),
      ),
    ).resolves.toEqual([]);
  });

  it('captures versions and staged objects created immediately before the purge batch', async () => {
    spyBeforeBatch(fixture.db, async () => {
      await seedPackageVersion(fixture.db, '2.0.0');
      await runSql(
        fixture.db`INSERT INTO "npm_attachments" ${fixture.db.insert({
          id: 'late-tarball',
          packageName: '@acme/widget',
          version: '2.0.0',
          kind: 'tarball',
          attachmentName: 'widget-2.0.0.tgz',
          contentType: 'application/octet-stream',
          r2Key: 'packages/widget-2.0.0.tgz',
          length: 12,
          sha1: '0123456789abcdef0123456789abcdef01234567',
          sha512Integrity: 'sha512-test',
          createdAt: 100,
        })}`,
      );
      await runSql(
        fixture.db`INSERT INTO "npm_staged_versions" ${fixture.db.insert({
          id: 'late-stage',
          packageName: '@acme/widget',
          version: '3.0.0',
          tag: 'latest',
          access: 'private',
          shasum: '0123456789abcdef0123456789abcdef01234567',
          documentR2Key: '_staged/late/document.json',
          tarballR2Key: '_staged/late/widget-3.0.0.tgz',
          actorType: 'user',
        })}`,
      );
    });

    const r2Keys = [
      'packages/widget-2.0.0.tgz',
      '_staged/late/document.json',
      '_staged/late/widget-3.0.0.tgz',
    ];
    const result = await purgePackage({
      data: { packageName: '@acme/widget', version: '', reason: 'cleanup' },
    });
    expect(result.r2Deleted).toEqual(r2Keys);
    expect(
      await runSql(
        Sql.readRows(
          schema.packageVersions,
          fixture.db`SELECT *
FROM "npm_package_versions"`,
        ),
      ),
    ).toEqual([]);
    expect(
      await runSql(
        Sql.readRows(
          schema.stagedVersions,
          fixture.db`SELECT *
FROM "npm_staged_versions"`,
        ),
      ),
    ).toEqual([]);
    const audit = await runSql(
      Sql.readFirst(
        schema.auditLogs,
        fixture.db`SELECT *
FROM "audit_logs"
WHERE "audit_logs"."event_type" = ${'npm.package.purge'}`,
      ),
    );
    expect(parseJsonObject(audit?.payloadJson ?? '{}')).toMatchObject({
      purgedVersions: ['2.0.0'],
      r2Keys,
      r2Deleted: r2Keys,
    });
  });

  it('audits direct grants removed by purging a whole package', async () => {
    await seedRegistryUser(fixture.db, {
      id: 'member-a',
      email: 'alice@example.com',
      role: 'member',
    });
    await runSql(
      fixture.db`INSERT INTO "npm_publish_grants" ${fixture.db.insert({ id: 'pgr_widget', userId: 'member-a', packageName: '@acme/widget', role: 'owner' })}`,
    );

    await purgePackage({ data: { packageName: '@acme/widget', version: '', reason: 'cleanup' } });

    expect(
      await runSql(
        Sql.readRows(
          schema.publishGrants,
          fixture.db`SELECT *
FROM "npm_publish_grants"`,
        ),
      ),
    ).toEqual([]);
    const event = await runSql(
      Sql.readFirst(
        schema.auditLogs,
        fixture.db`SELECT *
FROM "audit_logs"
WHERE "audit_logs"."event_type" = ${'npm.publish_grant.delete'}`,
      ),
    );
    expect(parseJsonObject(event?.payloadJson ?? '{}')).toMatchObject({
      grantId: 'pgr_widget',
      memberEmail: 'alice@example.com',
      packageName: '@acme/widget',
      role: 'owner',
      reason: 'package_purged',
    });
  });

  it('audits workload grants and revokes sessions that arrive just before a package purge', async () => {
    const expiresAt = Math.floor(Date.now() / 1000) + 900;
    await runSql(
      fixture.db`INSERT INTO "workloads" ${fixture.db.insert({
        id: 'wl_release',
        name: 'Release',
        provider: 'github',
        claimsJson: '{"repository":"acme/widget"}',
        subjectOwnerId: '42',
        subjectId: '9001',
        audience: 'npm:registry.example.com',
      })}`,
    );
    spyBeforeBatch(fixture.db, async () => {
      await runSql(
        fixture.db`INSERT INTO "npm_workload_grants" ${fixture.db.insert({
          id: 'wg_widget',
          workloadId: 'wl_release',
          packageName: '@acme/widget',
          permission: 'publish',
          allowPublish: 1,
        })}`,
      );
      await runSql(
        fixture.db`INSERT INTO "npm_tokens" ${fixture.db.insert({
          id: 'tok_session',
          name: 'OIDC session',
          tokenPrefix: 'prefix-session',
          tokenHash: 'hash-session',
          tokenMask: 'mask-session',
          ownerUserId: null,
          kind: 'oidc_session',
          expiresAt,
        })}`,
      );
      await runSql(
        fixture.db`INSERT INTO "npm_oidc_sessions" ${fixture.db.insert({
          tokenId: 'tok_session',
          provider: 'github',
          providerSubjectHash: 'hash',
          repository: 'acme/widget',
          expiresAt,
        })}`,
      );
      await runSql(
        fixture.db`INSERT INTO "npm_oidc_session_workloads" ${fixture.db.insert({ tokenId: 'tok_session', workloadId: 'wl_release' })}`,
      );
    });

    await purgePackage({ data: { packageName: '@acme/widget', version: '', reason: 'cleanup' } });

    expect(
      await runSql(
        Sql.readRows(
          schema.npmWorkloadGrants,
          fixture.db`SELECT *
FROM "npm_workload_grants"`,
        ),
      ),
    ).toEqual([]);
    const token = await runSql(
      Sql.readFirst(
        schema.tokens,
        fixture.db`SELECT *
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${'tok_session'}`,
      ),
    );
    expect(token?.revokedAt).not.toBeNull();
    const event = await runSql(
      Sql.readFirst(
        schema.auditLogs,
        fixture.db`SELECT *
FROM "audit_logs"
WHERE "audit_logs"."event_type" = ${'npm.workload_grant.delete'}`,
      ),
    );
    expect(event).toMatchObject({ targetType: 'artifact', targetId: '@acme/widget' });
    expect(parseJsonObject(event?.payloadJson ?? '{}')).toMatchObject({
      grantId: 'wg_widget',
      workloadId: 'wl_release',
      workloadName: 'Release',
      provider: 'github',
      permission: 'publish',
      actions: { allowPublish: true, allowStage: false, allowDistTag: false },
      reason: 'package_purged',
    });
  });

  it('quarantines README R2 keys when yanking package versions', async () => {
    await seedPackageVersion(fixture.db, '1.0.0');
    await runSql(fixture.db`UPDATE "npm_package_versions" SET "readme_r2_key" = ${'packages/widget-1.0.0-readme.md'}, "readme_filename" = ${'README.md'}, "readme_content_type" = ${'text/markdown'}, "readme_length" = ${128}
WHERE "npm_package_versions"."version" = ${'1.0.0'}`);
    await runSql(
      fixture.db`INSERT INTO "npm_attachments" ${fixture.db.insert({
        id: 'att_widget_100',
        packageName: '@acme/widget',
        version: '1.0.0',
        kind: 'tarball',
        attachmentName: 'widget-1.0.0.tgz',
        contentType: 'application/octet-stream',
        r2Key: 'packages/widget-1.0.0.tgz',
        length: 12,
        sha1: '0123456789abcdef0123456789abcdef01234567',
        sha512Integrity: 'sha512-test',
        createdAt: 100,
      })}`,
    );
    const putTexts = new Map<string, string>();
    bucket = {
      delete: vi.fn<BucketDelete>(async () => undefined),
      get: vi.fn<BucketGet>(async (r2Key) =>
        makeTestR2ObjectBody(
          r2Key,
          `body:${r2Key}`,
          r2Key.endsWith('.md') ? 'text/markdown' : 'application/octet-stream',
        ),
      ),
      head: vi.fn<BucketHead>(async () => null),
      put: vi.fn<BucketPut>(async (key, body) => {
        const text = await bodyToText(body);
        putTexts.set(key, text);
        return makeTestR2Object(key, text.length);
      }),
    };

    await yankPackageVersion({
      data: {
        packageName: '@acme/widget',
        version: '1.0.0',
        reason: 'policy violation',
      },
    });

    const audit = await runSql(
      Sql.readFirst(
        schema.auditLogs,
        fixture.db`SELECT *
FROM "audit_logs" LIMIT ${1}`,
      ),
    );
    const payload = parseYankAuditPayload(audit?.payloadJson ?? '{}');
    expect(payload.quarantinedR2Keys).toHaveLength(2);
    expect(payload.quarantinedR2Keys).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^quarantine\/evt_[A-Za-z0-9]{21}\/packages\/widget-1\.0\.0\.tgz$/),
        expect.stringMatching(
          /^quarantine\/evt_[A-Za-z0-9]{21}\/packages\/widget-1\.0\.0-readme\.md$/,
        ),
      ]),
    );
    expect(bucket.get).toHaveBeenCalledWith('packages/widget-1.0.0.tgz');
    expect(bucket.get).toHaveBeenCalledWith('packages/widget-1.0.0-readme.md');
    expect(bucket.delete).toHaveBeenCalledWith('packages/widget-1.0.0.tgz');
    expect(bucket.delete).toHaveBeenCalledWith('packages/widget-1.0.0-readme.md');
    const readmePutCall = bucket.put.mock.calls.find(([key]) => key.endsWith('readme.md'));
    expect(readmePutCall?.[0]).toMatch(
      /^quarantine\/evt_[A-Za-z0-9]{21}\/packages\/widget-1\.0\.0-readme\.md$/,
    );
    expect(readmePutCall?.[2]).toEqual({ httpMetadata: { contentType: 'text/markdown' } });
    expect(putTexts.get(readmePutCall?.[0] ?? '')).toBe('body:packages/widget-1.0.0-readme.md');
    expect(payload).toMatchObject({
      reason: 'policy violation',
      yankedVersions: ['1.0.0'],
    });
  });

  /**
   * Seeds a package with `count` active versions and a tarball for each.
   */
  async function seedVersions(count: number) {
    const versions = Array.from({ length: count }, (_, index) => `1.0.${index}`);
    await Promise.all(versions.map((version) => seedPackageVersion(fixture.db, version)));

    await seedRows(
      fixture.db,
      'npm_attachments',
      versions.map((version) => ({
        id: `att_${version}`,
        packageName: '@acme/widget',
        version,
        kind: 'tarball' as const,
        attachmentName: `widget-${version}.tgz`,
        contentType: 'application/octet-stream',
        r2Key: `packages/widget-${version}.tgz`,
        length: 12,
        sha1: '0123456789abcdef0123456789abcdef01234567',
        sha512Integrity: 'sha512-test',
        createdAt: 100,
      })),
    );
    return versions;
  }

  async function seedYankable(version = '1.0.0') {
    await seedPackageVersion(fixture.db, version);
    await runSql(fixture.db`UPDATE "npm_package_versions" SET "readme_r2_key" = ${'packages/widget-1.0.0-readme.md'}, "readme_filename" = ${'README.md'}
WHERE "npm_package_versions"."version" = ${version}`);
    await runSql(
      fixture.db`INSERT INTO "npm_attachments" ${fixture.db.insert({
        id: 'att_widget_100',
        packageName: '@acme/widget',
        version,
        kind: 'tarball',
        attachmentName: 'widget-1.0.0.tgz',
        contentType: 'application/octet-stream',
        r2Key: 'packages/widget-1.0.0.tgz',
        length: 12,
        sha1: '0123456789abcdef0123456789abcdef01234567',
        sha512Integrity: 'sha512-test',
        createdAt: 100,
      })}`,
    );
  }

  const yankAudit = async () =>
    (
      await runSql(
        Sql.readRows(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"
WHERE "audit_logs"."event_type" = ${'npm.package.yank'}`,
        ),
      )
    ).map((row) => ({
      id: row.id,
      payloadJson: row.payloadJson,
      payload: parseYankAuditPayload(row.payloadJson),
    }));

  describe('d1 bound parameter limit', () => {
    it.each([99, 100, 101])('purges a package with %i versions', async (count) => {
      await seedVersions(count);

      const result = await purgePackage({
        data: { packageName: '@acme/widget', version: '', reason: 'cleanup' },
      });
      expect(result.r2DeletedCount + result.r2DeleteFailedCount).toBe(count);
      expect(
        await runSql(
          Sql.readRows(
            schema.packageVersions,
            fixture.db`SELECT *
FROM "npm_package_versions"`,
          ),
        ),
      ).toHaveLength(0);
      expect(
        await runSql(
          Sql.readRows(
            schema.attachments,
            fixture.db`SELECT *
FROM "npm_attachments"`,
          ),
        ),
      ).toHaveLength(0);
      expect(
        await runSql(
          Sql.readRows(
            schema.packages,
            fixture.db`SELECT *
FROM "npm_packages"`,
          ),
        ),
      ).toHaveLength(0);
    });

    it.each([99, 100, 101])('yanks every version of a package with %i versions', async (count) => {
      await seedVersions(count);

      await yankPackageVersion({
        data: { packageName: '@acme/widget', version: '', reason: 'cleanup' },
      });

      const rows = await runSql(
        Sql.readRows(
          schema.packageVersions,
          fixture.db`SELECT *
FROM "npm_package_versions"`,
        ),
      );
      expect(rows).toHaveLength(count);
      expect(rows.every((row) => row.status === 'yanked')).toBe(true);
      const audit = await runSql(
        Sql.readFirst(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"
WHERE "audit_logs"."event_type" = ${'npm.package.yank'}`,
        ),
      );
      expect(parseYankAuditPayload(audit?.payloadJson ?? '{}').yankedVersions).toHaveLength(count);
    });
  });

  describe('yank with a failing quarantine move', () => {
    it('commits the yank with a durable record, then a retry completes the remaining moves', async () => {
      await seedYankable();
      const fake = memoryBucket({
        'packages/widget-1.0.0.tgz': 'tarball',
        'packages/widget-1.0.0-readme.md': 'readme',
      });
      bucket = fake.bucket;
      fake.failPutFor.add('readme.md');

      await expect(
        yankPackageVersion({
          data: { packageName: '@acme/widget', version: '1.0.0', reason: 'bad' },
        }),
      ).rejects.toThrow(
        'The yank was saved, but 1 stored file could not be moved to quarantine. Use Finish yank on the version to try again.',
      );

      const version = await runSql(
        Sql.readFirst(
          schema.packageVersions,
          fixture.db`SELECT *
FROM "npm_package_versions"`,
        ),
      );
      expect(version?.status).toBe('yanked');
      const [row] = await yankAudit();
      expect(row?.payload).toMatchObject({
        reason: 'bad',
        yankedVersions: ['1.0.0'],
        quarantine: 'pending',
        quarantineFailed: [
          { r2Key: 'packages/widget-1.0.0-readme.md', reason: 'ObjectStorage.put' },
        ],
      });
      // The storage operation is recorded, not the driver message.
      expect(row?.payloadJson).not.toContain('R2 unavailable');
      expect(row?.payload.quarantinedR2Keys).toHaveLength(1);
      expect(fake.store.has('packages/widget-1.0.0.tgz')).toBe(false);
      expect(fake.store.has('packages/widget-1.0.0-readme.md')).toBe(true);

      fake.failPutFor.clear();
      await expect(
        yankPackageVersion({
          data: { packageName: '@acme/widget', version: '1.0.0', reason: 'ignored on retry' },
        }),
      ).resolves.toEqual({ ok: true });

      const rows = await yankAudit();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.payload).toMatchObject({ reason: 'bad', quarantine: 'complete' });
      expect(rows[0]?.payload.quarantinedR2Keys).toHaveLength(2);
      expect(rows[0]?.payload.quarantineFailed).toBeUndefined();
      expect(fake.store.has('packages/widget-1.0.0-readme.md')).toBe(false);
      expect([...fake.store.keys()].toSorted()).toEqual([
        `quarantine/${rows[0]?.id}/packages/widget-1.0.0-readme.md`,
        `quarantine/${rows[0]?.id}/packages/widget-1.0.0.tgz`,
      ]);
    });

    it('marks the version as pending quarantine in the package detail until Finish yank completes it', async () => {
      await seedYankable();
      const fake = memoryBucket({
        'packages/widget-1.0.0.tgz': 'tarball',
        'packages/widget-1.0.0-readme.md': 'readme',
      });
      bucket = fake.bucket;
      fake.failPutFor.add('readme.md');
      await expect(
        yankPackageVersion({
          data: { packageName: '@acme/widget', version: '1.0.0', reason: 'bad' },
        }),
      ).rejects.toThrow(/Use Finish yank on the version/u);

      const pendingDetail = await getPackageDetail({ data: { packageName: '@acme/widget' } });
      expect(pendingDetail?.operation.versions).toEqual([
        { version: '1.0.0', status: 'yanked', deprecated: null, quarantinePending: true },
      ]);

      // What the "Finish yank" button sends.
      const finish = { data: { packageName: '@acme/widget', version: '1.0.0' } };
      await expect(finishPackageYank(finish)).rejects.toThrow(/Use Finish yank on the version/u);
      fake.failPutFor.clear();
      await expect(finishPackageYank(finish)).resolves.toEqual({ ok: true });

      const finishedDetail = await getPackageDetail({ data: { packageName: '@acme/widget' } });
      expect(finishedDetail?.operation.versions).toEqual([
        { version: '1.0.0', status: 'yanked', deprecated: null, quarantinePending: false },
      ]);
      expect((await yankAudit())[0]?.payload).toMatchObject({
        reason: 'bad',
        quarantine: 'complete',
      });
    });

    it('counts an object another run already moved, even when that run did not record it', async () => {
      await seedYankable();
      const fake = memoryBucket({
        'packages/widget-1.0.0.tgz': 'tarball',
        'packages/widget-1.0.0-readme.md': 'readme',
      });
      bucket = fake.bucket;
      fake.failPutFor.add('readme.md');
      await expect(
        yankPackageVersion({
          data: { packageName: '@acme/widget', version: '1.0.0', reason: 'bad' },
        }),
      ).rejects.toThrow(/could not be moved/u);
      const [pending] = await yankAudit();
      // A concurrent retry moved the README, then lost its audit update.
      fake.store.set(`quarantine/${pending?.id}/packages/widget-1.0.0-readme.md`, 'readme');
      fake.store.delete('packages/widget-1.0.0-readme.md');

      fake.failPutFor.clear();
      await finishPackageYank({ data: { packageName: '@acme/widget', version: '1.0.0' } });

      const [row] = await yankAudit();
      expect(row?.payload.quarantine).toBe('complete');
      expect(
        (row?.payload.quarantinedR2Keys ?? []).toSorted((left, right) => left.localeCompare(right)),
      ).toEqual([
        `quarantine/${row?.id}/packages/widget-1.0.0-readme.md`,
        `quarantine/${row?.id}/packages/widget-1.0.0.tgz`,
      ]);
    });

    it('does not reopen a quarantine that a concurrent run completed', async () => {
      await seedYankable();
      const fake = memoryBucket({
        'packages/widget-1.0.0.tgz': 'tarball',
        'packages/widget-1.0.0-readme.md': 'readme',
      });
      bucket = fake.bucket;
      fake.failPutFor.add('readme.md');
      await expect(
        yankPackageVersion({
          data: { packageName: '@acme/widget', version: '1.0.0', reason: 'bad' },
        }),
      ).rejects.toThrow(/could not be moved/u);
      const [pending] = await yankAudit();
      const completed = JSON.stringify({
        ...pending?.payload,
        quarantine: 'complete',
        quarantineFailed: undefined,
      });
      // While this retry runs (its README move still fails), another request completes the record.
      fake.onPut.current = async () => {
        await runSql(fixture.db`UPDATE "audit_logs" SET "payload_json" = ${completed}
WHERE "audit_logs"."id" = ${pending?.id ?? ''}`);
      };

      await expect(
        finishPackageYank({ data: { packageName: '@acme/widget', version: '1.0.0' } }),
      ).resolves.toEqual({ ok: true });

      const [row] = await yankAudit();
      expect(row?.payloadJson).toBe(completed);
    });

    it('finishes an old yank without touching a version published again under the same number', async () => {
      await seedYankable();
      const fake = memoryBucket({
        'packages/widget-1.0.0.tgz': 'tarball',
        'packages/widget-1.0.0-readme.md': 'readme',
      });
      bucket = fake.bucket;
      fake.failPutFor.add('readme.md');
      await expect(
        yankPackageVersion({
          data: { packageName: '@acme/widget', version: '1.0.0', reason: 'bad' },
        }),
      ).rejects.toThrow(/could not be moved/u);
      await purgePackage({
        data: { packageName: '@acme/widget', version: '1.0.0', reason: 'cleanup' },
      });
      const replacementKey = 'packages/widget/1.0.0/attempt-2/widget-1.0.0.tgz';
      fake.store.set(replacementKey, 'replacement');
      fake.failPutFor.clear();
      await seedPackageVersion(fixture.db, '1.0.0');
      await runSql(
        fixture.db`INSERT INTO "npm_attachments" ${fixture.db.insert({
          id: 'att_widget_replacement',
          packageName: '@acme/widget',
          version: '1.0.0',
          kind: 'tarball',
          attachmentName: 'widget-1.0.0.tgz',
          contentType: 'application/octet-stream',
          r2Key: replacementKey,
          length: 11,
          sha1: '0123456789abcdef0123456789abcdef01234567',
          sha512Integrity: 'sha512-test',
          createdAt: 200,
        })}`,
      );

      const finish = { data: { packageName: '@acme/widget', version: '1.0.0' } };
      await expect(finishPackageYank(finish)).resolves.toEqual({ ok: true });

      expect(await widgetVersions()).toEqual([
        { version: '1.0.0', status: 'active', deprecated: null, quarantinePending: false },
      ]);
      expect(fake.store.get(replacementKey)).toBe('replacement');
      const rows = await yankAudit();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.payload).toMatchObject({ reason: 'bad', quarantine: 'complete' });

      // Nothing is left to finish, and the replacement can still be yanked on purpose.
      await expect(finishPackageYank(finish)).rejects.toThrow('No unfinished yank was found');
      await yankPackageVersion({
        data: { packageName: '@acme/widget', version: '1.0.0', reason: 'also bad' },
      });
      expect((await widgetVersions())?.[0]?.status).toBe('yanked');
      expect(fake.store.has(replacementKey)).toBe(false);
    });

    it('finishes the yank of a version longer than 128 characters', async () => {
      const version = '1.0.0-' + 'a'.repeat(123);
      await seedYankable(version);
      const fake = memoryBucket({
        'packages/widget-1.0.0.tgz': 'tarball',
        'packages/widget-1.0.0-readme.md': 'readme',
      });
      bucket = fake.bucket;
      fake.failPutFor.add('readme.md');
      await expect(
        yankPackageVersion({ data: { packageName: '@acme/widget', version, reason: 'bad' } }),
      ).rejects.toThrow(/could not be moved/u);

      fake.failPutFor.clear();
      await expect(
        finishPackageYank({ data: { packageName: '@acme/widget', version } }),
      ).resolves.toEqual({ ok: true });
      expect((await yankAudit())[0]?.payload.quarantine).toBe('complete');
    });

    it('keeps the version, its tags and the audit log unchanged when the yank batch fails', async () => {
      await seedYankable();
      await runSql(
        fixture.db`INSERT INTO "npm_dist_tags" ${fixture.db.insert({
          packageName: '@acme/widget',
          tag: 'beta',
          version: '1.0.0',
          createdAt: 1,
          updatedAt: 1,
        })}`,
      );
      const tagsBefore = await runSql(
        Sql.readRows(
          schema.distTags,
          fixture.db`SELECT *
FROM "npm_dist_tags"`,
        ),
      );
      bucket = memoryBucket({}).bucket;
      spyFailOnBatch(fixture.db, /UPDATE npm_package_versions/i);

      await expect(
        yankPackageVersionUnmapped({
          data: { packageName: '@acme/widget', version: '1.0.0', reason: 'bad' },
        }),
      ).rejects.toThrow('forced purge batch failure');

      expect(
        (
          await runSql(
            Sql.readFirst(
              schema.packageVersions,
              fixture.db`SELECT *
FROM "npm_package_versions"`,
            ),
          )
        )?.status,
      ).toBe('active');
      expect(await yankAudit()).toEqual([]);
      expect(
        await runSql(
          Sql.readRows(
            schema.distTags,
            fixture.db`SELECT *
FROM "npm_dist_tags"`,
          ),
        ),
      ).toEqual(tagsBefore);
    });

    it('still reports an unknown version once nothing is left to finish', async () => {
      await seedYankable();
      const fake = memoryBucket({});
      bucket = fake.bucket;
      await yankPackageVersion({
        data: { packageName: '@acme/widget', version: '1.0.0', reason: 'bad' },
      });
      expect((await yankAudit())[0]?.payload.quarantine).toBe('complete');

      await expect(
        yankPackageVersion({
          data: { packageName: '@acme/widget', version: '1.0.0', reason: 'again' },
        }),
      ).rejects.toThrow('Active version not found');
    });
  });

  /**
   * Seeds an organization or direct workload grant with a live OIDC session token for package
   * purge/yank security regression tests.
   */
  async function seedOrgWorkloadSession(options: {
    orgId?: string;
    scope?: string;
    workloadId: string;
    tokenId: string;
    targetPackage: string;
    directGrantPackage?: string;
  }) {
    const expiresAt = Math.floor(Date.now() / 1000) + 900;
    const orgId = options.orgId ?? 'org_acme';
    const scope = options.scope ?? '@acme';
    await runSql(
      fixture.db`INSERT OR IGNORE INTO "npm_organizations" ${fixture.db.insert({
        id: orgId,
        slug: scope.slice(1),
        scope,
        displayName: 'Acme',
      })}`,
    );
    await runSql(
      fixture.db`UPDATE "npm_packages" SET "organization_id" = ${orgId}, "scope" = ${scope}
WHERE "npm_packages"."name" = ${'@acme/widget'}`,
    );
    await runSql(
      fixture.db`INSERT OR IGNORE INTO "workloads" ${fixture.db.insert({
        id: options.workloadId,
        name: options.workloadId,
        provider: 'github',
        claimsJson: '{"repository":"acme/widget"}',
        subjectOwnerId: '42',
        subjectId: options.workloadId,
        audience: 'npm:registry.example.com',
      })}`,
    );
    if (options.directGrantPackage !== undefined) {
      await runSql(
        fixture.db`INSERT OR IGNORE INTO "npm_workload_grants" ${fixture.db.insert({
          id: `wg_pkg_${options.workloadId}`,
          workloadId: options.workloadId,
          packageName: options.directGrantPackage,
          permission: 'publish',
          allowPublish: 1,
        })}`,
      );
    } else {
      await runSql(
        fixture.db`INSERT OR IGNORE INTO "npm_workload_grants" ${fixture.db.insert({
          id: `wg_org_${options.workloadId}`,
          workloadId: options.workloadId,
          organizationId: orgId,
          permission: 'publish',
          allowPublish: 1,
        })}`,
      );
    }

    await runSql(
      fixture.db`INSERT INTO "npm_tokens" ${fixture.db.insert({
        id: options.tokenId,
        name: `OIDC session ${options.tokenId}`,
        tokenPrefix: `pref-${options.tokenId}`,
        tokenHash: `hash-${options.tokenId}`,
        tokenMask: 'npm_***',
        ownerUserId: null,
        kind: 'oidc_session',
        expiresAt,
      })}`,
    );
    await runSql(
      fixture.db`INSERT INTO "npm_token_scopes" ${fixture.db.insert({
        tokenId: options.tokenId,
        entity: 'package',
        action: 'publish',
        target: options.targetPackage,
      })}`,
    );
    await runSql(
      fixture.db`INSERT INTO "npm_oidc_sessions" ${fixture.db.insert({
        tokenId: options.tokenId,
        provider: 'github',
        providerSubjectHash: `sub-${options.tokenId}`,
        repository: 'acme/widget',
        expiresAt,
      })}`,
    );
    await runSql(
      fixture.db`INSERT INTO "npm_oidc_session_workloads" ${fixture.db.insert({
        tokenId: options.tokenId,
        workloadId: options.workloadId,
      })}`,
    );
  }

  describe('security regressions', () => {
    it('revokes org-grant OIDC sessions for the purged package without revoking sibling packages', async () => {
      await seedOrgWorkloadSession({
        workloadId: 'wl_org',
        tokenId: 'tok_widget_org',
        targetPackage: '@acme/widget',
      });
      await seedOrgWorkloadSession({
        workloadId: 'wl_org',
        tokenId: 'tok_other_org',
        targetPackage: '@acme/other',
      });

      await purgePackage({
        data: { packageName: '@acme/widget', version: '', reason: 'compromised' },
      });

      const widgetToken = await runSql(
        Sql.readFirst(
          schema.tokens,
          fixture.db`SELECT * FROM "npm_tokens" WHERE "npm_tokens"."id" = ${'tok_widget_org'}`,
        ),
      );
      const otherToken = await runSql(
        Sql.readFirst(
          schema.tokens,
          fixture.db`SELECT * FROM "npm_tokens" WHERE "npm_tokens"."id" = ${'tok_other_org'}`,
        ),
      );
      const workload = await runSql(
        Sql.readFirst(
          schema.workloads,
          fixture.db`SELECT * FROM "workloads" WHERE "workloads"."id" = ${'wl_org'}`,
        ),
      );
      expect(widgetToken?.revokedAt).not.toBeNull();
      expect(otherToken?.revokedAt).toBeNull();
      expect(workload?.authVersion).toBe(1);
    });

    it('revokes OIDC sessions when single-version purge removes the last active version only', async () => {
      await seedPackageVersion(fixture.db, '1.0.0');
      await seedPackageVersion(fixture.db, '2.0.0');
      await seedOrgWorkloadSession({
        workloadId: 'wl_org',
        tokenId: 'tok_org_single',
        targetPackage: '@acme/widget',
      });
      await seedOrgWorkloadSession({
        workloadId: 'wl_pkg',
        tokenId: 'tok_pkg_single',
        targetPackage: '@acme/widget',
        directGrantPackage: '@acme/widget',
      });

      // Purging 1.0.0 leaves 2.0.0 active: sessions stay live.
      await purgePackage({
        data: { packageName: '@acme/widget', version: '1.0.0', reason: 'old' },
      });
      const afterFirst = await runSql(
        Sql.readRows(
          schema.tokens,
          fixture.db`SELECT * FROM "npm_tokens" WHERE "npm_tokens"."kind" = ${'oidc_session'}`,
        ),
      );
      expect(afterFirst.every((token) => token.revokedAt === null)).toBe(true);

      // Purging 2.0.0 leaves zero active versions: both org-grant and direct-grant sessions revoke.
      await purgePackage({
        data: { packageName: '@acme/widget', version: '2.0.0', reason: 'last' },
      });
      const afterLast = await runSql(
        Sql.readRows(
          schema.tokens,
          fixture.db`SELECT * FROM "npm_tokens" WHERE "npm_tokens"."kind" = ${'oidc_session'}`,
        ),
      );
      expect(afterLast.every((token) => token.revokedAt !== null)).toBe(true);
      const workloads = await runSql(
        Sql.readRows(schema.workloads, fixture.db`SELECT * FROM "workloads"`),
      );
      expect(workloads.every((row) => row.authVersion === 1)).toBe(true);
    });

    it('revokes direct and org-grant OIDC sessions and bumps auth_version when yank removes all active versions', async () => {
      await seedPackageVersion(fixture.db, '1.0.0');
      await seedPackageVersion(fixture.db, '2.0.0');
      await seedOrgWorkloadSession({
        workloadId: 'wl_org',
        tokenId: 'tok_yank_org',
        targetPackage: '@acme/widget',
      });
      await seedOrgWorkloadSession({
        workloadId: 'wl_pkg',
        tokenId: 'tok_yank_pkg',
        targetPackage: '@acme/widget',
        directGrantPackage: '@acme/widget',
      });

      // Partial yank leaves 2.0.0 active: sessions remain valid.
      await yankPackageVersion({
        data: { packageName: '@acme/widget', version: '1.0.0', reason: 'partial' },
      });
      expect(
        (
          await runSql(
            Sql.readRows(
              schema.tokens,
              fixture.db`SELECT * FROM "npm_tokens" WHERE "npm_tokens"."kind" = ${'oidc_session'}`,
            ),
          )
        ).every((token) => token.revokedAt === null),
      ).toBe(true);

      // Yanking the final active version revokes both sessions and bumps auth_version.
      await yankPackageVersion({
        data: { packageName: '@acme/widget', version: '2.0.0', reason: 'final' },
      });
      expect(
        (
          await runSql(
            Sql.readRows(
              schema.tokens,
              fixture.db`SELECT * FROM "npm_tokens" WHERE "npm_tokens"."kind" = ${'oidc_session'}`,
            ),
          )
        ).every((token) => token.revokedAt !== null),
      ).toBe(true);
      expect(
        (await runSql(Sql.readRows(schema.workloads, fixture.db`SELECT * FROM "workloads"`))).every(
          (row) => row.authVersion === 1,
        ),
      ).toBe(true);
    });

    it('deletes queued npm_hook_deliveries and their R2 payload snapshots on single-version and full purge', async () => {
      await seedPackageVersion(fixture.db, '1.0.0');
      await seedPackageVersion(fixture.db, '2.0.0');
      await runSql(
        fixture.db`INSERT INTO "npm_hooks" ${fixture.db.insert({
          id: 'hook_1',
          type: 'package',
          name: '@acme/widget',
          endpoint: 'https://hooks.example.com/npm',
          secret: 'enc',
          ownerUserId: 'operator-a',
        })}`,
      );
      await runSql(
        fixture.db`INSERT INTO "npm_hook_deliveries" ${fixture.db.insert([
          {
            id: 'hook_1:1',
            hookId: 'hook_1',
            changeSeq: 1,
            packageName: '@acme/widget',
            payloadKey: 'hook-deliveries/widget-1.json',
            signature: 'sig1',
            targetFingerprint: 'fp1',
            nextAttemptAt: 1000,
            createdAt: 100,
          },
          {
            id: 'hook_1:2',
            hookId: 'hook_1',
            changeSeq: 2,
            packageName: '@acme/other',
            payloadKey: 'hook-deliveries/other-2.json',
            signature: 'sig2',
            targetFingerprint: 'fp2',
            nextAttemptAt: 1000,
            createdAt: 100,
          },
        ])}`,
      );

      const singleResult = await purgePackage({
        data: { packageName: '@acme/widget', version: '1.0.0', reason: 'secret leaked' },
      });
      expect(singleResult.r2Deleted).toContain('hook-deliveries/widget-1.json');
      expect(bucket.delete).toHaveBeenCalledWith('hook-deliveries/widget-1.json');
      expect(bucket.delete).not.toHaveBeenCalledWith('hook-deliveries/other-2.json');
      expect(
        (
          await runSql(
            Sql.readRows(schema.hookDeliveries, fixture.db`SELECT * FROM "npm_hook_deliveries"`),
          )
        ).map((row) => row.id),
      ).toEqual(['hook_1:2']);

      // Re-queue a delivery for full-package purge as well.
      await runSql(
        fixture.db`INSERT INTO "npm_hook_deliveries" ${fixture.db.insert({
          id: 'hook_1:3',
          hookId: 'hook_1',
          changeSeq: 3,
          packageName: '@acme/widget',
          payloadKey: 'hook-deliveries/widget-3.json',
          signature: 'sig3',
          targetFingerprint: 'fp3',
          nextAttemptAt: 1000,
          createdAt: 101,
        })}`,
      );
      const fullResult = await purgePackage({
        data: { packageName: '@acme/widget', version: '', reason: 'full purge' },
      });
      expect(fullResult.r2Deleted).toContain('hook-deliveries/widget-3.json');
      expect(
        (
          await runSql(
            Sql.readRows(schema.hookDeliveries, fixture.db`SELECT * FROM "npm_hook_deliveries"`),
          )
        ).map((row) => row.id),
      ).toEqual(['hook_1:2']);
    });

    it('rejects setPackageVisibility for non-existent packages without writing audit logs', async () => {
      await seedRegistryUser(fixture.db, {
        id: 'member-org',
        email: 'org-member@example.com',
        role: 'member',
      });
      await runSql(
        fixture.db`INSERT INTO "npm_organizations" ${fixture.db.insert({
          id: 'org_acme',
          slug: 'acme',
          scope: '@acme',
          displayName: 'Acme',
        })}`,
      );
      await runSql(
        fixture.db`INSERT INTO "npm_publish_grants" ${fixture.db.insert({
          id: 'pgr_org',
          userId: 'member-org',
          organizationId: 'org_acme',
          role: 'owner',
        })}`,
      );
      serverFunctionMocks.user.id = 'member-org';
      serverFunctionMocks.user.role = 'member';

      await expect(
        setPackageVisibility({
          data: { packageName: '@acme/nonexistent', visibility: 'private' },
        }),
      ).rejects.toThrow('Package not found');
      expect(
        await runSql(Sql.readRows(schema.auditLogs, fixture.db`SELECT * FROM "audit_logs"`)),
      ).toEqual([]);
    });

    it('rejects invalid dist-tag names and deleting the latest dist-tag', async () => {
      await seedPackageVersion(fixture.db, '1.0.0');

      await Promise.all(
        ['1.0.0', '^1.0.0', 'foo/bar', '.hidden', 'a b'].map((badTag) =>
          expect(
            setDistTag({
              data: { packageName: '@acme/widget', tag: badTag, version: '1.0.0' },
            }),
          ).rejects.toThrow('Dist-tag name is invalid.'),
        ),
      );

      await expect(
        deleteDistTag({ data: { packageName: '@acme/widget', tag: 'latest' } }),
      ).rejects.toThrow('The latest dist-tag cannot be removed.');
    });
  });
});

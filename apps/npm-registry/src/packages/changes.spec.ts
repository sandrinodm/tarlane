import { Database } from '@tarlane/db/d1';
import { applyD1Migrations } from 'cloudflare:test';
import { Effect } from 'effect';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';

import { testEnv } from '../test/env.ts';
import { publishDocument, put, seedToken } from '../test/npm-fixtures.ts';
import { fetchWithRegistryAuthDisabled, registryAuthHeaders } from '../test/registry-auth.ts';
import { runRegistry } from '../test/run.ts';
import { latestChangeSeqFor, listAllPackages, listPackageChanges } from './changes.ts';

beforeAll(() => applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS));
afterEach(() => vi.restoreAllMocks());

it('replays the cursor second so updates after a snapshot are not skipped', async () => {
  const name = `sync-${crypto.randomUUID()}`;
  expect((await put(await seedToken('sync'), name, publishDocument(name, '1.0.0'))).status).toBe(
    200,
  );
  const clock = vi.spyOn(Date, 'now').mockReturnValue(2_000_100);
  await testEnv.DB.prepare('UPDATE npm_packages SET updated_at = ? WHERE name = ?')
    .bind(1999, name)
    .run();
  const first = await runRegistry(testEnv, listAllPackages({ kind: 'all' }, null));
  clock.mockReturnValue(2_000_900);
  await testEnv.DB.prepare('UPDATE npm_packages SET updated_at = ?, description = ? WHERE name = ?')
    .bind(2000, 'changed later in the same second', name)
    .run();
  const next = await runRegistry(
    testEnv,
    listAllPackages({ kind: 'all' }, Math.floor(Number(first._updated) / 1000)),
  );
  expect(next[name]).toMatchObject({ description: 'changed later in the same second' });
});

it('captures the next cursor before querying so concurrent writes remain discoverable', async () => {
  const name = `concurrent-${crypto.randomUUID()}`;
  expect(
    (await put(await seedToken('concurrent'), name, publishDocument(name, '1.0.0'))).status,
  ).toBe(200);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(3_000_100);
  await testEnv.DB.prepare(
    'UPDATE npm_packages SET updated_at = ?, description = NULL WHERE name = ?',
  )
    .bind(2999, name)
    .run();
  const first = await runRegistry(
    testEnv,
    Effect.gen(function* () {
      const database = yield* Database;
      return yield* listAllPackages({ kind: 'all' }, null).pipe(
        Effect.provideService(Database, {
          ...database,
          query: (operation, query) =>
            database.query(operation, query).pipe(
              Effect.tap(() => {
                if (operation !== 'all.packages') {
                  return Effect.void;
                }

                clock.mockReturnValue(3_002_100);
                return database.query(
                  'test.concurrentWrite',
                  (
                    db,
                  ) => db`UPDATE "npm_packages" SET "updated_at" = ${3001}, "description" = ${'written during the response'}
WHERE "npm_packages"."name" = ${name}`,
                );
              }),
            ),
        }),
      );
    }),
  );
  expect(first._updated).toBe(3_000_100);
  expect(first[name]).toMatchObject({ description: undefined });
  const next = await runRegistry(
    testEnv,
    listAllPackages({ kind: 'all' }, Math.floor(Number(first._updated) / 1000)),
  );
  expect(next[name]).toMatchObject({ description: 'written during the response' });
});

it('announces a package that becomes readable for a caller', async () => {
  const admin = await seedToken('changes-flip-admin');
  const reader = await seedToken('changes-flip-reader', {
    kind: 'automation',
    ownerRole: 'member',
  });
  const name = `changes-flip-${crypto.randomUUID()}`;
  await put(admin, name, { ...publishDocument(name, '1.0.0'), access: 'restricted' });
  // A later public change moves the reader's position past the private package.
  const later = `changes-flip-later-${crypto.randomUUID()}`;
  await put(admin, later, publishDocument(later, '1.0.0'));
  /**
   * Reads the change feed as the reader.
   */
  const poll = async (since: number) => {
    const response = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/_changes?since=${since}&limit=1000`,
      { headers: registryAuthHeaders(reader) },
    );
    return response.json<{ last_seq: number; results: Array<{ id: string }> }>();
  };
  const before = await poll(0);
  expect(before.results.map(({ id }) => id)).not.toContain(name);

  /**
   * Sets the package access as the administrator.
   */
  const setAccess = (access: string) =>
    fetchWithRegistryAuthDisabled(testEnv, `/-/package/${name}/access`, {
      method: 'POST',
      headers: { ...registryAuthHeaders(admin), 'Content-Type': 'application/json' },
      body: JSON.stringify({ access }),
    });
  expect((await setAccess('public')).status).toBe(200);
  const after = await poll(before.last_seq);
  expect(after.results.map(({ id }) => id)).toContain(name);

  // Setting the same access again is not a change.
  expect((await setAccess('public')).status).toBe(200);
  expect((await poll(after.last_seq)).results).toEqual([]);
});

it('scopes /_changes last_seq and since=now to caller visibility without leaking private mutations', async () => {
  const admin = await seedToken('changes-vis-admin');
  const reader = await seedToken('changes-vis-reader', { kind: 'automation', ownerRole: 'member' });
  const slug = `chvis${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await testEnv.DB.prepare(
    'INSERT INTO npm_organizations (id, slug, scope, display_name) VALUES (?, ?, ?, ?)',
  )
    .bind(`org-${slug}`, slug, `@${slug}`, slug)
    .run();

  const publicPkg = `changes-pub-${crypto.randomUUID()}`;
  const privatePkg = `@${slug}/changes-priv`;
  expect((await put(admin, publicPkg, publishDocument(publicPkg, '1.0.0'))).status).toBe(200);

  const restrictedFilter = {
    kind: 'readable' as const,
    packageNames: [],
    scopes: [],
    includeAllPrivate: false,
  };
  const publicSeq = await runRegistry(testEnv, latestChangeSeqFor(restrictedFilter));
  expect(
    (
      await put(admin, privatePkg, {
        ...publishDocument(privatePkg, '1.0.0'),
        access: 'restricted',
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await put(admin, privatePkg, {
        ...publishDocument(privatePkg, '1.1.0'),
        access: 'restricted',
      })
    ).status,
  ).toBe(200);

  const adminHead = await runRegistry(testEnv, latestChangeSeqFor({ kind: 'all' }));
  expect(adminHead).toBeGreaterThan(publicSeq);

  const restrictedList = await runRegistry(testEnv, listPackageChanges(restrictedFilter, 0, 1000));
  expect(restrictedList.last_seq).toBe(publicSeq);

  const sinceNowResponse = await fetchWithRegistryAuthDisabled(testEnv, '/_changes?since=now', {
    headers: registryAuthHeaders(reader),
  });
  expect(sinceNowResponse.status).toBe(200);
  await expect(sinceNowResponse.json()).resolves.toMatchObject({
    results: [],
    last_seq: publicSeq,
  });
});

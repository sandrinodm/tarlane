import type { DatabaseClient } from '@tarlane/db/d1';

import { createUnusedD1 } from '@/test/bindings.ts';
import { runRaw } from '@/test/runtime.ts';
import { it as effectIt } from '@effect/vitest';
import { Ids } from '@tarlane/crypto';
import * as schema from '@tarlane/db';
import { Database, makeDatabase } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { Effect, Fiber, Layer } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import type { RegistryManagementFixture } from '../../test/test-utils.ts';
import type { LinkUserIdentityInput, LoginProvider } from './users.service.ts';

import { createRegistryManagementFixture, seedRegistryUser } from '../../test/test-utils.ts';
import { Users } from './users.service.ts';

/**
 * Deferred promise gate used to synchronize interleaved concurrency tests deterministically.
 */
function makeGate() {
  let releaseGate: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  return {
    promise,
    release: () => {
      releaseGate?.();
    },
  };
}

/**
 * Runs `Users` operations over an Effect SQL client, rejecting with the raw failure.
 */
function runUsers<A, E>(
  db: DatabaseClient,
  use: (users: Users['Service']) => Effect.Effect<A, E>,
): Promise<A> {
  const layer = Users.layer.pipe(
    Layer.provide(
      Layer.mergeAll(Layer.succeed(Database, makeDatabase(db, createUnusedD1())), Ids.layer),
    ),
  );
  return runRaw(Users.use(use), layer);
}

/**
 * Links or refreshes a provider identity for a user.
 */
function linkUserIdentity(db: DatabaseClient, input: LinkUserIdentityInput) {
  return runUsers(db, (users) => users.linkIdentity(input));
}

/**
 * Builds link input for one provider subject.
 */
function link(userId: string, provider: LoginProvider, providerSubject: string, now = 1000) {
  return {
    userId,
    provider,
    providerSubject,
    email: `${userId}@example.com`,
    emailVerified: true,
    now,
  };
}

/**
 * Layer whose identity insert signals `onReached` and waits for `gate`, so another link can finish
 * first without relying on fixed sleeps.
 */
function gatedInsertLayer(db: DatabaseClient, gate: Promise<void>, onReached: () => void) {
  const base = makeDatabase(db, createUnusedD1());
  return Layer.succeed(
    Database,
    Database.of({
      ...base,
      query: (operation, run) =>
        operation === 'userIdentities.insert'
          ? Effect.sync(onReached).pipe(
              Effect.andThen(Effect.promise(() => gate)),
              Effect.andThen(base.query(operation, run)),
            )
          : base.query(operation, run),
    }),
  );
}

describe('linkUserIdentity subject pinning', () => {
  let fixture: RegistryManagementFixture;

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    await seedRegistryUser(fixture.db, { id: 'user-a', email: 'user-a@example.com' });
    await seedRegistryUser(fixture.db, { id: 'user-b', email: 'user-b@example.com' });
  });

  afterEach(() => {
    fixture.close();
  });

  /**
   * Lists the stored identity subjects for a user and provider.
   */
  async function subjects(userId: string, provider: LoginProvider): Promise<Array<string>> {
    const rows = await runSql(
      Sql.readRows(
        schema.userIdentities,
        fixture.db`SELECT *
FROM "user_identities"
WHERE "user_identities"."user_id" = ${userId}`,
      ),
    );
    return rows.filter((row) => row.provider === provider).map((row) => row.providerSubject);
  }

  it.each(['okta', 'auth0', 'google', 'github'] as const)(
    'refreshes the pinned %s identity on repeated sign in',
    async (provider) => {
      const first = await linkUserIdentity(fixture.db, link('user-a', provider, 'sub-1'));
      const again = await linkUserIdentity(fixture.db, link('user-a', provider, 'sub-1', 2000));
      expect(again).toBe(first);
      expect(await subjects('user-a', provider)).toEqual(['sub-1']);
    },
  );

  it.each(['okta', 'auth0', 'google', 'github'] as const)(
    'rejects a second %s subject for a user that already has one',
    async (provider) => {
      await linkUserIdentity(fixture.db, link('user-a', provider, 'sub-1'));

      const error = await linkUserIdentity(fixture.db, link('user-a', provider, 'sub-2')).catch(
        (error_: unknown) => error_,
      );
      expect(error).toMatchObject({ _tag: 'ProviderIdentityError', reason: 'subject_mismatch' });
      expect(await subjects('user-a', provider)).toEqual(['sub-1']);
    },
  );

  it('pins subjects per provider, so another provider can still link', async () => {
    await linkUserIdentity(fixture.db, link('user-a', 'okta', 'sub-1'));

    await expect(
      linkUserIdentity(fixture.db, link('user-a', 'auth0', 'sub-9')),
    ).resolves.toBeTypeOf('string');
  });

  it('still rejects a subject that belongs to another user', async () => {
    await linkUserIdentity(fixture.db, link('user-a', 'okta', 'sub-1'));

    const error = await linkUserIdentity(fixture.db, link('user-b', 'okta', 'sub-1')).catch(
      (error_: unknown) => error_,
    );
    expect(error).toMatchObject({ _tag: 'ProviderIdentityError', reason: 'conflict' });
  });

  it('allows a new subject once the old identity is unlinked', async () => {
    const first = await linkUserIdentity(fixture.db, link('user-a', 'okta', 'sub-1'));
    await runSql(fixture.db`DELETE FROM "user_identities"
WHERE "user_identities"."id" = ${first}`);

    await expect(linkUserIdentity(fixture.db, link('user-a', 'okta', 'sub-2'))).resolves.toBeTypeOf(
      'string',
    );
    expect(await subjects('user-a', 'okta')).toEqual(['sub-2']);
  });

  it('keeps exactly one identity when two different subjects sign in concurrently', async () => {
    const results = await Promise.allSettled([
      linkUserIdentity(fixture.db, link('user-a', 'auth0', 'sub-1')),
      linkUserIdentity(fixture.db, link('user-a', 'auth0', 'sub-2')),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(await subjects('user-a', 'auth0')).toHaveLength(1);
  });

  it('pins out the second subject when both first sign-ins pass the pre-check before either inserts', async () => {
    // A inserts only after B has linked completely: the interleaving that used to leave
    // two identities for one user and provider (A sorted last by id, B first).
    const reached = makeGate();
    const gate = makeGate();
    const first = runRaw(
      Users.use((users) => users.linkIdentity(link('user-a', 'auth0', 'sub-z'))),
      Users.layer.pipe(
        Layer.provide(
          Layer.mergeAll(gatedInsertLayer(fixture.db, gate.promise, reached.release), Ids.layer),
        ),
      ),
    ).catch((error_: unknown) => error_);
    await reached.promise;

    const second = await linkUserIdentity(fixture.db, link('user-a', 'auth0', 'sub-a'));
    gate.release();
    const error = await first;

    expect(second).toBeTypeOf('string');
    expect(error).toMatchObject({ _tag: 'ProviderIdentityError', reason: 'subject_mismatch' });
    expect(await subjects('user-a', 'auth0')).toEqual(['sub-a']);
  });

  it('refreshes instead of failing when the same subject links twice at once', async () => {
    const reached = makeGate();
    const gate = makeGate();
    const first = runRaw(
      Users.use((users) => users.linkIdentity(link('user-a', 'github', 'sub-1'))),
      Users.layer.pipe(
        Layer.provide(
          Layer.mergeAll(gatedInsertLayer(fixture.db, gate.promise, reached.release), Ids.layer),
        ),
      ),
    );
    await reached.promise;
    const second = await linkUserIdentity(fixture.db, link('user-a', 'github', 'sub-1'));
    gate.release();

    await expect(first).resolves.toBe(second);
    expect(await subjects('user-a', 'github')).toEqual(['sub-1']);
  });

  effectIt.effect(
    'accepts the same subject linked after its subject lookup but before its provider lookup',
    () =>
      Effect.gen(function* () {
        const reached = makeGate();
        const released = makeGate();
        const base = makeDatabase(fixture.db, createUnusedD1());
        const database = Layer.succeed(
          Database,
          Database.of({
            ...base,
            query: (operation, run) =>
              operation === 'userIdentities.findByUserProvider'
                ? Effect.sync(reached.release).pipe(
                    Effect.andThen(Effect.promise(() => released.promise)),
                    Effect.andThen(base.query(operation, run)),
                  )
                : base.query(operation, run),
          }),
        );
        const first = yield* Users.use((users) =>
          users.linkIdentity(link('user-a', 'github', 'sub-1', 2000)),
        ).pipe(
          Effect.provide(Users.layer.pipe(Layer.provide(Layer.mergeAll(database, Ids.layer)))),
          Effect.forkChild,
        );
        yield* Effect.promise(() => reached.promise);
        const second = yield* Effect.promise(() =>
          linkUserIdentity(fixture.db, link('user-a', 'github', 'sub-1')),
        );
        released.release();

        expect(yield* Fiber.join(first)).toBe(second);
        expect(yield* Effect.promise(() => subjects('user-a', 'github'))).toEqual(['sub-1']);
        const row = yield* Effect.promise(() =>
          runSql(
            Sql.readFirst(
              schema.userIdentities,
              fixture.db`SELECT *
FROM "user_identities"`,
            ),
          ),
        );
        expect(row).toMatchObject({ id: second, updatedAt: 2000 });
      }),
  );
});

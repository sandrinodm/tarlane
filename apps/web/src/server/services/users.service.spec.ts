import type { DatabaseClient } from '@tarlane/db/d1';
import type { Effect } from 'effect';

import { createUnusedD1 } from '@/test/bindings.ts';
import { runRaw } from '@/test/runtime.ts';
import { Ids } from '@tarlane/crypto';
import * as schema from '@tarlane/db';
import { Database, makeDatabase } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { Layer } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import type { RegistryManagementFixture } from '../../test/test-utils.ts';
import type { LinkUserIdentityInput } from './users.service.ts';

import { createRegistryManagementFixture } from '../../test/test-utils.ts';
import { resolveLoginUser, Users } from './users.service.ts';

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
 * Finds a user by canonical lowercase email.
 */
function findUserByEmail(db: DatabaseClient, email: string) {
  return runUsers(db, (users) => users.findByEmail(email));
}

/**
 * Links or refreshes a provider identity for a user.
 */
function linkUserIdentity(db: DatabaseClient, input: LinkUserIdentityInput) {
  return runUsers(db, (users) => users.linkIdentity(input));
}

describe('resolveLoginUser', () => {
  it('allows users with a verified matching email', () => {
    const result = resolveLoginUser({
      user: {
        id: 'user-1',
        email: 'Admin@Example.com',
      },
      email: 'admin@example.com',
    });
    expect(result).toEqual({ ok: true, userId: 'user-1' });
  });

  it('denies unknown users and email mismatches', () => {
    expect(
      resolveLoginUser({
        user: null,
        email: 'admin@example.com',
      }),
    ).toEqual({ ok: false, reason: 'unknown_user' });

    expect(
      resolveLoginUser({
        user: {
          id: 'user-1',
          email: 'admin@example.com',
        },
        email: 'other@example.com',
      }),
    ).toEqual({ ok: false, reason: 'email_mismatch' });
  });
});

describe('user identity services', () => {
  let fixture: RegistryManagementFixture;

  beforeEach(() => {
    fixture = createRegistryManagementFixture();
  });

  afterEach(() => {
    fixture.close();
  });

  it('creates provider identity ids without special characters', async () => {
    await runSql(
      fixture.db`INSERT INTO "users" ${fixture.db.insert({ id: 'user-a', email: 'a@example.com' })}`,
    );

    const id = await linkUserIdentity(fixture.db, {
      userId: 'user-a',
      provider: 'google',
      providerSubject: 'provider-subject',
      email: 'a@example.com',
      emailVerified: true,
      providerClaims: { sub: 'provider-subject' },
      now: 100,
    });
    expect(id).toMatch(/^idn_[A-Za-z0-9]{21}$/);
  });

  it('rejects linking a provider identity already owned by a different user', async () => {
    await runSql(
      fixture.db.batch(
        [
          { id: 'user-a', email: 'a@example.com' },
          { id: 'user-b', email: 'b@example.com' },
        ].map((record) => fixture.db`INSERT INTO "users" ${fixture.db.insert(record)}`),
      ),
    );
    await runSql(
      fixture.db`INSERT INTO "user_identities" ${fixture.db.insert({
        id: 'identity-existing',
        userId: 'user-a',
        provider: 'google',
        providerSubject: 'provider-subject',
        email: 'a@example.com',
        emailVerified: 1,
        providerClaims: '{}',
        createdAt: 100,
        updatedAt: 100,
      })}`,
    );

    await expect(
      linkUserIdentity(fixture.db, {
        userId: 'user-b',
        provider: 'google',
        providerSubject: 'provider-subject',
        email: 'b@example.com',
        emailVerified: true,
        providerClaims: { sub: 'provider-subject' },
        now: 200,
      }),
    ).rejects.toMatchObject({
      _tag: 'ProviderIdentityError',
      reason: 'conflict',
      message: 'Provider identity is linked to a different user',
    });

    const identity = await runSql(
      Sql.first(
        {
          userId: schema.userIdentities.fields.userId,
          email: schema.userIdentities.fields.email,
          emailVerified: schema.userIdentities.fields.emailVerified,
          providerClaims: schema.userIdentities.fields.providerClaims,
          updatedAt: schema.userIdentities.fields.updatedAt,
        },
        fixture.db`SELECT "user_identities"."user_id" AS "userId",
  "user_identities"."email",
  "user_identities"."email_verified" AS "emailVerified",
  "user_identities"."provider_claims_json" AS "providerClaims",
  "user_identities"."updated_at" AS "updatedAt"
FROM "user_identities"
WHERE "user_identities"."id" = ${'identity-existing'}`,
      ),
    );
    expect(identity).toEqual({
      userId: 'user-a',
      email: 'a@example.com',
      emailVerified: 1,
      providerClaims: '{}',
      updatedAt: 100,
    });
  });

  it('finds users by canonical lowercase email without matching mixed-case duplicates', async () => {
    await runSql(
      fixture.db.batch(
        [
          { id: 'user-lowercase', email: 'admin@example.com' },
          { id: 'user-mixedcase', email: 'Admin@example.com' },
        ].map((record) => fixture.db`INSERT INTO "users" ${fixture.db.insert(record)}`),
      ),
    );

    const user = await findUserByEmail(fixture.db, 'ADMIN@example.com');
    expect(user).toEqual({
      id: 'user-lowercase',
      email: 'admin@example.com',
    });
  });

  it('refuses linking an identity when the user email changed concurrently', async () => {
    await runSql(
      fixture.db`INSERT INTO "users" ${fixture.db.insert({ id: 'user-a', email: 'new@example.com' })}`,
    );

    await expect(
      linkUserIdentity(fixture.db, {
        userId: 'user-a',
        provider: 'okta',
        providerSubject: 'okta-sub',
        email: 'old@example.com',
        emailVerified: true,
        now: 200,
      }),
    ).rejects.toMatchObject({
      _tag: 'ProviderIdentityError',
      reason: 'email_mismatch',
    });
  });
});

import { createUnusedD1 } from '@/test/bindings.ts';
import { it } from '@effect/vitest';
import { Hashing, Ids } from '@tarlane/crypto';
import * as schema from '@tarlane/db';
import { Database, makeDatabase } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { Cause, Effect, Exit, Layer, Predicate } from 'effect';
import { afterEach, beforeEach, describe, expect } from 'vite-plus/test';

import type { RegistryManagementFixture } from '../../test/test-utils.ts';

import { createRegistryManagementFixture } from '../../test/test-utils.ts';
import { IdpLogout } from './idp-logout.service.ts';

describe('logout replay cleanup through the D1 driver', () => {
  let fixture: RegistryManagementFixture;

  beforeEach(() => {
    fixture = createRegistryManagementFixture();
    fixture.sqliteDb.exec(
      "INSERT INTO users (id, email, role) VALUES ('u1', 'ada@example.com', 'member')",
    );
  });

  afterEach(() => fixture.close());

  /**
   * Provides the real logout service over the Effect D1 driver and the test binding.
   */
  function services() {
    return IdpLogout.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Database, makeDatabase(fixture.db, createUnusedD1())),
          Hashing.layer,
          Ids.layer,
        ),
      ),
    );
  }

  for (const provider of ['auth0', 'okta'] as const) {
    it.effect(
      `cleans completed records and abandoned pending records during ${provider} batches`,
      () =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            runSql(
              fixture.db.batch(
                [
                  {
                    provider: 'okta',
                    issuer: 'issuer',
                    jtiHash: 'completed-expired',
                    status: 'completed',
                    expiresAt: 160 - 86_400,
                    createdAt: 0,
                  },
                  {
                    provider: 'okta',
                    issuer: 'issuer',
                    jtiHash: 'completed-live',
                    status: 'completed',
                    expiresAt: 161 - 86_400,
                    createdAt: 0,
                  },
                  {
                    provider: 'okta',
                    issuer: 'issuer',
                    jtiHash: 'completed-recent',
                    status: 'completed',
                    expiresAt: 160,
                    createdAt: 0,
                  },
                  {
                    provider: 'okta',
                    issuer: 'issuer',
                    jtiHash: 'pending-recent',
                    status: 'pending',
                    expiresAt: 160,
                    createdAt: 0,
                  },
                  {
                    provider: 'okta',
                    issuer: 'issuer',
                    jtiHash: 'pending-grace-boundary',
                    status: 'pending',
                    expiresAt: 161 - 86_400,
                    createdAt: 0,
                  },
                  {
                    provider: 'okta',
                    issuer: 'issuer',
                    jtiHash: 'pending-abandoned',
                    status: 'pending',
                    expiresAt: 160 - 86_400,
                    createdAt: 0,
                  },
                ].map(
                  (record) =>
                    fixture.db`INSERT INTO "auth_logout_token_replays" ${fixture.db.insert(record)}`,
                ),
              ),
            ),
          );
          const logout = yield* IdpLogout;
          if (provider === 'okta') {
            yield* logout.claimJti({ provider, issuer: 'issuer', jti: 'new', exp: 300, now: 161 });
            yield* logout.bindJtiTarget({
              provider,
              issuer: 'issuer',
              jti: 'new',
              target: { userId: 'u1', subjectFormat: 'email' },
            });
            expect(
              yield* logout.applyOktaRevocation({
                issuer: 'issuer',
                jti: 'new',
                exp: 300,
                now: 161,
                userId: 'u1',
                subjectFormat: 'email',
                revokeRegistryTokens: true,
              }),
            ).toMatchObject({ replayed: false });
          } else {
            expect(
              yield* logout.applyAuth0Logout({
                issuer: 'issuer',
                jti: 'new',
                exp: 300,
                iat: 100,
                now: 161,
                sub: 'sub',
                sid: null,
              }),
            ).toMatchObject({ replayed: false });
          }

          const rows = yield* Effect.promise(() =>
            runSql(
              Sql.readRows(
                schema.authLogoutTokenReplays,
                fixture.db`SELECT *
FROM "auth_logout_token_replays"`,
              ),
            ),
          );
          const retained = rows.map((row) => row.jtiHash);
          expect(retained).toContain('completed-live');
          expect(retained).toContain('completed-recent');
          expect(retained).toContain('pending-recent');
          expect(retained).toContain('pending-grace-boundary');
          expect(retained).not.toContain('completed-expired');
          expect(retained).not.toContain('pending-abandoned');
          expect(rows).toHaveLength(5);
        }).pipe(Effect.provide(services())),
    );
  }

  it.effect('fails with a defect when the replay record is gone at target binding', () =>
    Effect.gen(function* () {
      const logout = yield* IdpLogout;
      const key = { provider: 'okta', issuer: 'issuer', jti: 'vanished' } as const;
      yield* logout.claimJti({ ...key, exp: 300, now: 161 });
      yield* Effect.promise(() => runSql(fixture.db`DELETE FROM "auth_logout_token_replays"`));

      const exit = yield* Effect.exit(
        logout.bindJtiTarget({ ...key, target: { userId: 'u1', subjectFormat: 'email' } }),
      );
      const defect = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
      expect(Predicate.isError(defect)).toBe(true);
      expect(Predicate.isError(defect) ? defect.message : undefined).toBe(
        'logout_replay_unfinished',
      );
    }).pipe(Effect.provide(services())),
  );
});

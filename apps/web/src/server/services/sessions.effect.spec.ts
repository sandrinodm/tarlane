import { createUnusedD1 } from '@/test/bindings.ts';
import { testServices } from '@/test/runtime.ts';
import { it as effectIt } from '@effect/vitest';
import { Hashing, Ids } from '@tarlane/crypto';
import * as schema from '@tarlane/db';
import { Database, DatabaseError, makeDatabase } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { Cause, Effect, Exit, Layer, Schema } from 'effect';
import { afterEach, beforeEach, describe, expect } from 'vite-plus/test';

import type { RegistryManagementFixture } from '../../test/test-utils.ts';
import type { CreateSessionInput } from './sessions.service.ts';

import { createRegistryManagementFixture, seedRegistryUser } from '../../test/test-utils.ts';
import { hashSessionId } from '../auth/session-token.server.ts';
import { Sessions } from './sessions.service.ts';

const encodeJsonUnknown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isDatabaseError = Schema.is(DatabaseError);

const input = (token: string): CreateSessionInput => ({
  userId: 'user-1',
  token,
  lastIp: '203.0.113.9',
  now: 100,
  idleExpiresAt: 1000,
  absoluteExpiresAt: 5000,
  loginProvider: 'github',
  providerSubject: 'subject',
  providerSessionId: null,
  authTime: 90,
});

describe('Sessions service', () => {
  let fixture: RegistryManagementFixture;

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    await seedRegistryUser(fixture.db, { id: 'user-1', email: 'user@example.com', role: 'member' });
  });

  afterEach(() => {
    fixture.close();
  });

  const run = <A>(effect: Effect.Effect<A, never, Sessions>) =>
    effect.pipe(
      Effect.provide(Sessions.layer.pipe(Layer.provide(testServices({ db: fixture.db })))),
    );

  effectIt.effect('creates opaque tokens from 32 random bytes encoded as base64url', () =>
    Effect.gen(function* () {
      const token = yield* (yield* Sessions).newToken;
      expect(token).toBe('AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE');
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    }).pipe(
      Effect.provide(
        Sessions.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Hashing.layer,
              Ids.layerTest,
              Layer.succeed(Database, makeDatabase(fixture.db, createUnusedD1())),
            ),
          ),
        ),
      ),
    ),
  );

  effectIt.effect('stores only the SHA-256 hash of the token, under a ses_ row id', () =>
    run(
      Effect.gen(function* () {
        const id = yield* (yield* Sessions).create(input('raw-token'));
        const row = yield* Effect.promise(() =>
          runSql(
            Sql.readFirst(
              schema.userSessions,
              fixture.db`SELECT *
FROM "user_sessions"`,
            ),
          ),
        );
        const hash = yield* hashSessionId('raw-token').pipe(Effect.provide(Hashing.layer));

        expect(id).toMatch(/^ses_[0-9A-Za-z]{21}$/);
        expect(row).toMatchObject({
          id,
          sessionId: hash,
          userId: 'user-1',
          lastIp: '203.0.113.9',
          createdAt: 100,
          lastSeenAt: 100,
          idleExpiresAt: 1000,
          absoluteExpiresAt: 5000,
          loginProvider: 'github',
          providerSubject: 'subject',
          providerSessionId: null,
          authTime: 90,
        });
        expect(encodeJsonUnknown(row)).not.toContain('raw-token');
      }),
    ),
  );

  effectIt.effect('loads, touches and revokes a session', () =>
    run(
      Effect.gen(function* () {
        const sessions = yield* Sessions;
        yield* sessions.create(input('raw-token'));

        expect(yield* sessions.loadUser('wrong-token', 200, 900)).toBeNull();
        expect(yield* sessions.loadUser('raw-token', 200, 900)).toMatchObject({
          userId: 'user-1',
          email: 'user@example.com',
          role: 'member',
        });
        expect(
          yield* Effect.promise(() =>
            runSql(
              Sql.readFirst(
                schema.userSessions,
                fixture.db`SELECT *
FROM "user_sessions"`,
              ),
            ),
          ),
        ).toMatchObject({
          lastSeenAt: 200,
          idleExpiresAt: 1100,
        });

        yield* sessions.revoke('raw-token');
        expect(yield* sessions.loadUser('raw-token', 200, 900)).toBeNull();
      }),
    ),
  );

  effectIt.effect('makes a failed query a defect that carries the driver error', () =>
    Effect.gen(function* () {
      const driver = new Error('D1_ERROR: database is locked');
      const base = makeDatabase(fixture.db, createUnusedD1());
      const failing = Layer.succeed(
        Database,
        Database.of({
          ...base,
          query: (operation: string) =>
            Effect.fail(new DatabaseError({ operation, cause: driver })),
        }),
      );
      const exit = yield* Effect.exit(
        Sessions.use((sessions) => sessions.revoke('raw-token')).pipe(
          Effect.provide(
            Sessions.layer.pipe(Layer.provide(Layer.mergeAll(Hashing.layer, Ids.layer, failing))),
          ),
        ),
      );
      const defect = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
      expect(isDatabaseError(defect)).toBe(true);
      expect(isDatabaseError(defect) ? defect.cause : undefined).toBe(driver);
    }),
  );
});

import { createUnusedD1 } from '@/test/bindings.ts';
import { testServices } from '@/test/runtime.ts';
import { it as effectIt } from '@effect/vitest';
import { Ids } from '@tarlane/crypto';
import * as schema from '@tarlane/db';
import { Database, DatabaseError, makeDatabase } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { layerFixedClock } from '@tarlane/workers/test';
import { Cause, Effect, Exit, Layer, Schema } from 'effect';
import { afterEach, beforeEach, describe, expect } from 'vite-plus/test';

import type { RegistryManagementFixture } from '../../test/test-utils.ts';

import { createRegistryManagementFixture, seedRegistryUser } from '../../test/test-utils.ts';
import { AuditLogs } from './audit-logs.service.ts';

const parseJsonObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const isDatabaseError = Schema.is(DatabaseError);

describe('AuditLogs service', () => {
  let fixture: RegistryManagementFixture;

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    await seedRegistryUser(fixture.db, { id: 'user-1', email: 'user@example.com' });
  });

  afterEach(() => {
    fixture.close();
  });

  const run = <A>(effect: Effect.Effect<A, never, AuditLogs>, now = 1_700_000_000_000) =>
    effect.pipe(
      Effect.provide(
        Layer.mergeAll(
          AuditLogs.layer.pipe(Layer.provide(testServices({ db: fixture.db }))),
          layerFixedClock(now),
        ),
      ),
    );

  effectIt.effect('writes an authenticated event with the current time and an evt_ id', () =>
    run(
      Effect.gen(function* () {
        const id = yield* AuditLogs.use((logs) =>
          logs.write({
            eventType: 'npm.token.created',
            actor: { userId: 'user-1', label: 'user@example.com' },
            targetType: 'token',
            targetId: 'tok_1',
            ipAddress: '203.0.113.9',
            payload: { name: 'ci' },
          }),
        );
        const row = yield* Effect.promise(() =>
          runSql(
            Sql.readFirst(
              schema.auditLogs,
              fixture.db`SELECT *
FROM "audit_logs"`,
            ),
          ),
        );

        expect(id).toMatch(/^evt_[0-9A-Za-z]{21}$/);
        expect(row).toMatchObject({
          id,
          eventType: 'npm.token.created',
          actorType: 'user',
          actorUserId: 'user-1',
          actorLabel: 'user@example.com',
          targetType: 'token',
          targetId: 'tok_1',
          ipAddress: '203.0.113.9',
          userAgent: null,
          artifactKind: null,
          createdAt: 1_700_000_000,
        });
        expect(parseJsonObject(row?.payloadJson ?? '')).toEqual({ name: 'ci' });
      }),
    ),
  );

  effectIt.effect('keeps an explicit id and time', () =>
    run(
      Effect.gen(function* () {
        const id = yield* AuditLogs.use((logs) =>
          logs.write({
            id: 'evt_fixed',
            eventType: 'x',
            actor: { userId: null, label: 'system' },
            targetType: null,
            targetId: null,
            now: 42,
          }),
        );
        expect(id).toBe('evt_fixed');
        expect(
          yield* Effect.promise(() =>
            runSql(
              Sql.readFirst(
                schema.auditLogs,
                fixture.db`SELECT *
FROM "audit_logs"`,
              ),
            ),
          ),
        ).toMatchObject({
          id: 'evt_fixed',
          createdAt: 42,
          payloadJson: '{}',
        });
      }),
    ),
  );

  effectIt.effect('writes an auth event for an anonymous or a known user', () =>
    run(
      Effect.gen(function* () {
        yield* AuditLogs.use((logs) =>
          logs.writeAuth({
            eventType: 'auth.login.failure',
            provider: 'github',
            reason: 'email_not_verified',
            now: 50,
          }),
        );
        const row = yield* Effect.promise(() =>
          runSql(
            Sql.readFirst(
              schema.auditLogs,
              fixture.db`SELECT *
FROM "audit_logs"`,
            ),
          ),
        );
        expect(row).toMatchObject({
          actorType: 'anonymous',
          actorUserId: null,
          targetType: null,
          createdAt: 50,
        });
        expect(parseJsonObject(row?.payloadJson ?? '')).toEqual({
          provider: 'github',
          reason: 'email_not_verified',
        });
      }),
    ),
  );

  effectIt.effect('makes a failed insert a defect that carries the driver error', () =>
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
        AuditLogs.use((logs) =>
          logs.write({
            eventType: 'x',
            actor: { userId: null, label: 'a' },
            targetType: null,
            targetId: null,
          }),
        ).pipe(
          Effect.provide(AuditLogs.layer.pipe(Layer.provide(Layer.mergeAll(Ids.layer, failing)))),
        ),
      );
      const defect = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
      expect(isDatabaseError(defect)).toBe(true);
      expect(isDatabaseError(defect) ? defect.cause : undefined).toBe(driver);
    }),
  );
});

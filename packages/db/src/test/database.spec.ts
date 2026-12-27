import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';

import { Database, DatabaseError, isUniqueConstraintViolation } from '../d1.ts';
import * as schema from '../index.ts';
import * as Sql from '../sql.ts';
import { layerTestDatabase, TestDatabaseRef } from './database.ts';

const user = { id: 'user_1', email: 'ada@example.test', displayName: 'Ada' };

describe('layerTestDatabase', () => {
  it.effect('inserts and reads back a users row through Database.query', () =>
    Effect.gen(function* () {
      const database = yield* Database;
      yield* database.query('insert', (db) => db`INSERT INTO "users" ${db.insert(user)}`);
      const rows = yield* database.query('select', (db) =>
        Sql.readRows(
          schema.users,
          db`SELECT *
FROM "users"`,
        ),
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: 'user_1', email: 'ada@example.test' });
    }).pipe(Effect.provide(layerTestDatabase)),
  );

  it.effect('rolls back a batch that violates a unique constraint', () =>
    Effect.gen(function* () {
      const database = yield* Database;
      const error = yield* database
        .query('batch', (db) =>
          Sql.batch(db, [
            db`INSERT INTO "users" ${db.insert(user)}`,
            db`INSERT INTO "users" ${db.insert({ ...user, email: 'other@example.test' })}`,
          ]),
        )
        .pipe(Effect.flip);
      const count = yield* database.query('count', (db) =>
        Effect.map(
          db<{ total: number }>`select count(*) as total from users`,
          (result) => result[0]?.total,
        ),
      );

      expect(error).toBeInstanceOf(DatabaseError);
      expect(isUniqueConstraintViolation(error)).toBe(true);
      expect(count).toBe(0);
    }).pipe(Effect.provide(layerTestDatabase)),
  );

  it.effect('fails d1 with a clear message', () =>
    Effect.gen(function* () {
      const error = yield* Database.use((database) =>
        database.d1('raw', (binding) => binding.prepare('select 1').run()),
      ).pipe(Effect.flip);
      expect(error).toBeInstanceOf(DatabaseError);
      expect(error.cause).toBeInstanceOf(Error);
      if (error.cause instanceof Error) {
        expect(error.cause.message).toContain(
          'raw D1 statements are not supported by the test database',
        );
      }
    }).pipe(Effect.provide(layerTestDatabase)),
  );

  it.effect('exposes the raw handle and records executed SQL', () =>
    Effect.gen(function* () {
      const database = yield* Database;
      const ref = yield* TestDatabaseRef;
      ref.sqlite.exec("insert into users (id, email) values ('u', 'e')");
      const count = yield* database.query('count', (db) =>
        Effect.map(
          db<{ total: number }>`select count(*) as total from users`,
          (result) => result[0]?.total,
        ),
      );
      expect(count).toBe(1);
      expect(ref.statements.some((sql) => sql.toLowerCase().includes('count(*)'))).toBe(true);
    }).pipe(Effect.provide(layerTestDatabase)),
  );

  it.effect('closes the database when the layer scope closes', () =>
    Effect.gen(function* () {
      const ref = yield* TestDatabaseRef.use(Effect.succeed).pipe(
        Effect.provide(layerTestDatabase),
      );
      expect(ref.sqlite.isOpen).toBe(false);
    }),
  );

  it.effect('gives every build its own database', () =>
    Effect.gen(function* () {
      yield* Database.use((database) =>
        database.query('insert', (db) => db`INSERT INTO "users" ${db.insert(user)}`),
      ).pipe(Effect.provide(layerTestDatabase));

      const count = yield* Database.use((database) =>
        database.query('count', (db) =>
          Effect.map(
            db<{ total: number }>`select count(*) as total from users`,
            (result) => result[0]?.total,
          ),
        ),
      ).pipe(Effect.provide(layerTestDatabase));
      expect(count).toBe(0);
    }),
  );
});

describe('D1 result decoding', () => {
  it.effect('decodes reads and returning rows in order within one atomic batch', () =>
    Effect.gen(function* () {
      const database = yield* Database;
      const [created, found, none] = yield* database.query('users.createAndRead', (client) =>
        Sql.batch(client, [
          Sql.rows(
            { id: schema.users.fields.id },
            client`INSERT INTO users ${client.insert(user)} RETURNING id`,
          ),
          Sql.readRows(schema.users, client`SELECT * FROM users WHERE id=${user.id}`),
          Sql.rows(
            { id: schema.users.fields.id },
            client`SELECT id FROM users WHERE id IN ${Sql.list([])}`,
          ),
        ]),
      );
      expect(created).toEqual([{ id: user.id }]);
      expect(found[0]).toMatchObject(user);
      expect(none).toEqual([]);
    }).pipe(Effect.provide(layerTestDatabase)),
  );

  it.effect('fails a bad projection without leaking the rejected value', () =>
    Effect.gen(function* () {
      const database = yield* Database;
      const error = yield* database
        .query('users.role', (client) =>
          Sql.first({ role: schema.users.fields.role }, client`SELECT ${user.email} AS role`),
        )
        .pipe(Effect.flip);
      expect(error).toBeInstanceOf(DatabaseError);
      expect(error.message).toContain('Invalid database result');
      expect(error.message).not.toContain(user.email);
      expect(String(error.cause)).not.toContain(user.email);
    }).pipe(Effect.provide(layerTestDatabase)),
  );
});

import { describe, expect, it } from '@effect/vitest';
import { Effect, Layer, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { ResolvedCloudflareTarget } from './auth.ts';

import { CloudflareOps } from './cloudflare-ops.ts';

const MIGRATIONS = join(import.meta.dirname, '../../../../packages/db/src/migrations');
const QueryBody = Schema.fromJsonString(Schema.Struct({ sql: Schema.String }));

const target: ResolvedCloudflareTarget = {
  accountId: '0123456789abcdef0123456789abcdef',
  authMethod: 'api_token',
  profileName: undefined,
  getAuthHeaders: Effect.succeed({ Authorization: 'Bearer test' }),
  getCloudflareProviderEnv: Effect.die('unused'),
};

/**
 * Opens an empty database, with every migration applied unless `migrated` is `false`.
 */
function openDatabase(migrated = true) {
  const db = new DatabaseSync(':memory:');
  if (migrated) {
    for (const file of readdirSync(MIGRATIONS).toSorted()) {
      db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
    }
  }

  return db;
}

/**
 * Inspects a stage whose D1 queries run on `db`. A missing `db` or `objects` answers HTTP 404.
 */
function inspect(params: { readonly db?: DatabaseSync; readonly objects?: ReadonlyArray<string> }) {
  const client = HttpClient.make((request, url) => {
    const respond = (status: number, result?: unknown) =>
      HttpClientResponse.fromWeb(
        request,
        Response.json({ success: status === 200, result }, { status }),
      );
    if (url.pathname.endsWith('/objects')) {
      return Effect.succeed(
        params.objects === undefined
          ? respond(404)
          : respond(
              200,
              params.objects.map((key) => ({ key, size: 1 })),
            ),
      );
    }

    if (params.db === undefined || request.body._tag !== 'Uint8Array') {
      return Effect.succeed(respond(404));
    }

    const { sql } = Schema.decodeSync(QueryBody)(new TextDecoder().decode(request.body.body));
    return Effect.succeed(respond(200, [{ success: true, results: params.db.prepare(sql).all() }]));
  });
  return Effect.gen(function* () {
    const ops = yield* CloudflareOps;
    return yield* ops.inspectStorageContents({ target, databaseIds: ['d1'], bucketNames: ['r2'] });
  }).pipe(
    Effect.provide(
      CloudflareOps.layerLive.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
    ),
  );
}

/**
 * Adds one dashboard user.
 */
function insertUser(db: DatabaseSync, id: string) {
  db.prepare(
    "INSERT INTO users (id, email, role, created_at, updated_at) VALUES (?, ?, 'admin', 1, 1)",
  ).run(id, `${id}@example.com`);
}

describe('inspectStorageContents', () => {
  it.effect('finds nothing in a fresh install with a seeded admin', () =>
    Effect.gen(function* () {
      const db = openDatabase();
      insertUser(db, 'usr_1');
      expect(yield* inspect({ db, objects: [] })).toEqual({
        databaseRows: [],
        nonEmptyBuckets: [],
      });
    }),
  );

  it.effect('reports added users and stored objects', () =>
    Effect.gen(function* () {
      const db = openDatabase();
      insertUser(db, 'usr_1');
      insertUser(db, 'usr_2');
      expect(yield* inspect({ db, objects: ['npm/a.tgz'] })).toEqual({
        databaseRows: [{ table: 'users', count: 2 }],
        nonEmptyBuckets: ['r2'],
      });
    }),
  );

  it.effect('accepts a database without tables and storage that is already gone', () =>
    Effect.gen(function* () {
      const nothing = { databaseRows: [], nonEmptyBuckets: [] };
      expect(yield* inspect({ db: openDatabase(false), objects: [] })).toEqual(nothing);
      expect(yield* inspect({})).toEqual(nothing);
    }),
  );

  it.effect('checks only tables that exist after every migration', () =>
    Effect.sync(() => {
      const source = readFileSync(join(import.meta.dirname, 'cloudflare-ops-contents.ts'), 'utf8');
      const checked = [...source.matchAll(/^ {2}\['(\w+)', \d\]/gmu)].map((match) => match[1]);
      const tables = openDatabase()
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => row.name);
      expect(checked.length).toBeGreaterThan(5);
      expect(tables).toEqual(expect.arrayContaining(checked));
    }),
  );
});

import { describe, expect, it } from '@effect/vitest';
import { Ids } from '@tarlane/crypto';
import { layerTestDatabase, TestDatabaseRef } from '@tarlane/db/test/database';
import { Effect, Layer } from 'effect';

import { mutateNpmDistTag } from './dist-tags.ts';

/**
 * Creates a package whose two active versions have different descriptions, with `latest` on 1.0.0.
 */
const seedPackage = Effect.fnUntraced(function* () {
  const { sqlite } = yield* TestDatabaseRef;
  sqlite.exec(
    `INSERT INTO npm_packages (name, normalized_name, visibility, metadata_rev)
     VALUES ('demo', 'demo', 'private', '1-a')`,
  );
  for (const version of ['1.0.0', '2.0.0']) {
    sqlite
      .prepare(
        `INSERT INTO npm_package_versions
           (package_name, version, status, manifest_json, abbreviated_manifest_json)
         VALUES ('demo', :version, 'active', :manifest, :manifest)`,
      )
      .run({
        version,
        manifest: `{"name":"demo","version":"${version}","description":"about ${version}"}`,
      });
  }

  sqlite.exec(
    `INSERT INTO npm_dist_tags (package_name, tag, version, created_at, updated_at)
     VALUES ('demo', 'latest', '1.0.0', 1, 1)`,
  );
  sqlite.exec(`UPDATE npm_packages SET latest_version = '1.0.0'`);
  return sqlite;
});

/**
 * Fields shared by every mutation in this file.
 */
const REQUEST = {
  packageName: 'demo',
  now: 5,
  eventId: 'event',
  actor: {
    actorType: 'system',
    actorUserId: null,
    actorTokenId: null,
    actorLabel: null,
    ipAddress: null,
    userAgent: null,
  },
} as const;

/**
 * A fresh database and deterministic ids for each test.
 */
const TestLayer = Layer.merge(layerTestDatabase, Ids.layerTest);

describe('mutateNpmDistTag', () => {
  it.effect('moves latest together with the package summary and the audit log', () =>
    Effect.gen(function* () {
      const sqlite = yield* seedPackage();
      yield* mutateNpmDistTag({ ...REQUEST, operation: 'set', tag: 'latest', version: '2.0.0' });

      expect({
        ...sqlite
          .prepare('SELECT latest_version, description, metadata_rev FROM npm_packages')
          .get(),
      }).toEqual({
        latest_version: '2.0.0',
        description: 'about 2.0.0',
        metadata_rev: expect.stringMatching(/^2-/),
      });
      expect({
        ...sqlite.prepare('SELECT event_type, artifact_reference FROM audit_logs').get(),
      }).toEqual({ event_type: 'npm.package.dist_tag.set', artifact_reference: '2.0.0' });
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('names what is missing', () =>
    Effect.gen(function* () {
      yield* seedPackage();
      const set = { ...REQUEST, operation: 'set', tag: 'next', version: '9.0.0' } as const;
      expect(yield* Effect.flip(mutateNpmDistTag(set))).toMatchObject({
        reason: 'version_not_found',
      });
      expect(
        yield* Effect.flip(mutateNpmDistTag({ ...set, packageName: 'missing' })),
      ).toMatchObject({ reason: 'package_not_found' });

      const remove = { ...REQUEST, operation: 'remove', tag: 'next' } as const;
      expect(
        yield* Effect.flip(mutateNpmDistTag({ ...remove, requireExisting: true })),
      ).toMatchObject({ reason: 'tag_not_found' });
      yield* mutateNpmDistTag({ ...remove, requireExisting: false });
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('plans again when another writer changed the package once', () =>
    Effect.gen(function* () {
      const sqlite = yield* seedPackage();
      yield* mutateNpmDistTag({
        ...REQUEST,
        operation: 'set',
        tag: 'next',
        version: '2.0.0',
      }).pipe(Effect.provide(layerRacingWriter(sqlite, 1)));

      expect({
        ...sqlite.prepare(`SELECT version FROM npm_dist_tags WHERE tag = 'next'`).get(),
      }).toEqual({ version: '2.0.0' });
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('reports a conflict and writes nothing when the package keeps changing', () =>
    Effect.gen(function* () {
      const sqlite = yield* seedPackage();
      const error = yield* mutateNpmDistTag({
        ...REQUEST,
        operation: 'set',
        tag: 'next',
        version: '2.0.0',
      }).pipe(Effect.provide(layerRacingWriter(sqlite, Infinity)), Effect.flip);
      expect(error).toMatchObject({ _tag: 'NpmDistTagError', reason: 'conflict' });
      expect(sqlite.prepare(`SELECT 1 FROM npm_dist_tags WHERE tag = 'next'`).all()).toEqual([]);
      expect(sqlite.prepare('SELECT 1 FROM audit_logs').all()).toEqual([]);
    }).pipe(Effect.provide(TestLayer)),
  );
});

/**
 * Ids that change the package revision for the first `times` calls. A mutation asks for random
 * bytes between reading its plan and writing, which is when another writer could get in.
 */
function layerRacingWriter(sqlite: TestDatabaseRef['Service']['sqlite'], times: number) {
  let calls = 0;
  return Layer.succeed(
    Ids,
    Ids.of({
      uuid: Effect.succeed('00000000-0000-4000-8000-000000000001'),
      randomBytes: (size) =>
        Effect.sync(() => {
          calls += 1;
          if (calls <= times) {
            sqlite.prepare('UPDATE npm_packages SET metadata_rev = ?').run(`${calls}-other`);
          }

          return new Uint8Array(size);
        }),
    }),
  );
}

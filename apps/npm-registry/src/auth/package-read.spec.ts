import { it } from '@effect/vitest';
import { Database } from '@tarlane/db/d1';
import { BackgroundWork, IncomingRequest } from '@tarlane/workers';
import { applyD1Migrations } from 'cloudflare:test';
import { Effect } from 'effect';
import { beforeAll, describe, expect } from 'vitest';

import { handleFile, handleListFiles } from '../routes/files/index.ts';
import {
  handleListDistTags,
  handlePackageMetadata,
  handlePackageTarball,
  handlePackageVersion,
} from '../routes/packages/index.ts';
import { packageArchive } from '../test/archive.ts';
import { testEnv } from '../test/env.ts';
import { get, publishDocument, put, seedToken, withTarball } from '../test/npm-fixtures.ts';
import { registryTestLayer, runRegistry } from '../test/run.ts';
import { authorizePackageRead } from './package-read.ts';
import { makeRequestAuth, RequestAuth } from './tokens.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe('hyphen package read authorization', () => {
  it.effect.each(['@scope/-pkg', '%40scope%2F-pkg'])(
    'authorizes the baseline-compatible scoped name %s',
    (name) =>
      Effect.gen(function* () {
        const auth = yield* makeRequestAuth(new Request('https://registry.example.com/'));
        const result = yield* authorizePackageRead(name).pipe(
          Effect.provideService(RequestAuth, auth),
        );
        expect(result.packageName.normalizedName).toBe('@scope/-pkg');
        expect(result.token).toBeNull();
      }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );
});

describe('visibility at content selection', () => {
  it('authorizes the visibility selected with each local artifact and validator', async () => {
    const name = `pkg-visibility-selection-${crypto.randomUUID()}`;
    const version = '1.0.0';
    const filename = `${name}-${version}.tgz`;
    const admin = await seedToken('selection-admin');
    const tarball = packageArchive(name, version, { 'index.js': 'export {};' });
    const published = await put(admin, name, withTarball(publishDocument(name, version), tarball));
    expect(published.status).toBe(200);
    await published.arrayBuffer();

    const packument = await get(admin, `/${name}`);
    const packumentTag = packument.headers.get('ETag') ?? '';
    expect(packumentTag).not.toBe('');
    await packument.arrayBuffer();

    const handlers = [
      ['packument', handlePackageMetadata(name)],
      ['conditional packument', handlePackageMetadata(name), packumentTag],
      ['version manifest', handlePackageVersion(name, version)],
      ['tarball', handlePackageTarball(name, filename)],
      ['dist-tags', handleListDistTags(name)],
      ['file listing', handleListFiles(name, version)],
      ['file contents', handleFile(name, version, 'index.js')],
    ] as const;
    await handlers.reduce(async (previous, entry) => {
      await previous;
      const [label, handle] = entry;
      const etag = entry[2];
      await setVisibility(name, 'public');
      const request = new Request('http://localhost/', {
        headers: etag === undefined ? {} : { 'If-None-Match': etag },
      });
      const denied = await runRegistry(
        { ...testEnv, PRIVATE_NOT_FOUND_MODE: 'hide' },
        Effect.gen(function* () {
          const database = yield* Database;
          const requestAuth = yield* makeRequestAuth(request);
          const changingVisibility = Database.of({
            ...database,
            query: (operation, query) => {
              const result = database.query(operation, query);
              if (operation !== 'packages.visibility') {
                return result;
              }

              return result.pipe(
                Effect.tap(() => Effect.promise(() => setVisibility(name, 'private'))),
              );
            },
          });
          return yield* handle.pipe(
            Effect.provideService(Database, changingVisibility),
            Effect.provideService(RequestAuth, requestAuth),
            Effect.provideService(IncomingRequest, request),
            Effect.provideService(BackgroundWork, { waitUntil: () => undefined }),
            Effect.flip,
          );
        }),
      );
      expect({ label, denied }).toMatchObject({
        label,
        denied: { _tag: 'RegistryError', status: 404 },
      });
    }, Promise.resolve());
  });
});

/**
 * Changes the test package visibility at a deterministic query boundary.
 */
async function setVisibility(name: string, visibility: 'private' | 'public'): Promise<void> {
  await testEnv.DB.prepare('UPDATE npm_packages SET visibility = ? WHERE name = ?')
    .bind(visibility, name)
    .run();
}

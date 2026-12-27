import { parseManifestPayload } from '@tarlane/oci';
import { beforeAll, describe, expect, it } from 'vitest';

import type { Env } from '../../env.ts';
import type { ManifestRow } from './index.ts';

import { overrideD1, wrapD1Statement } from '../../test/d1-spy.ts';
import {
  applyDockerTestMigrations,
  dockerBearerHeader,
  fetchDocker,
  seedDockerCredential,
  testEnv,
} from '../../test/docker-auth.ts';
import { overrideR2, spyOnR2 } from '../../test/r2-spy.ts';
import { runDocker, runDockerFailure } from '../../test/run.ts';
import { runDockerCleanup } from '../cleanup/index.ts';
import { digestBytes } from '../objects/blobs.ts';
import { MAX_OBJECT_WRITER_SECONDS } from '../objects/intents.ts';
import { dockerBlobKey } from '../objects/keys.ts';
import { ManifestStore } from './index.ts';

const encoder = new TextEncoder();
const MANIFEST_TYPE = 'application/vnd.oci.image.manifest.v1+json';

/**
 * Seeds a repository with one blob linked to it and returns the blob digest.
 */
async function seedBlob(repository: string, value: string): Promise<string> {
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
  )
    .bind(repository, repository)
    .run();
  const bytes = encoder.encode(value);
  const digest = await runDocker(testEnv, digestBytes(bytes));
  await testEnv.BUCKET.put(dockerBlobKey(digest, 'seed'), bytes);
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO docker_blobs (digest, size, r2_key) VALUES (?, ?, ?)',
  )
    .bind(digest, bytes.byteLength, dockerBlobKey(digest, 'seed'))
    .run();
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO docker_repository_blobs (repository_name, blob_digest) VALUES (?, ?)',
  )
    .bind(repository, digest)
    .run();
  return digest;
}

/**
 * Builds an image manifest body that names a config and one layer.
 */
function imageManifest(config: string, layer: string) {
  return {
    schemaVersion: 2,
    mediaType: MANIFEST_TYPE,
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: config, size: 15 },
    layers: [{ mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: layer, size: 14 }],
  };
}

/**
 * Pushes a manifest through the store, as the route does after validation.
 */
async function put(env: Env, repository: string, body: unknown, tags: Array<string> = ['latest']) {
  const bytes = encoder.encode(JSON.stringify(body));
  const digest = await runDocker(env, digestBytes(bytes));
  const manifest = parseManifestPayload(MANIFEST_TYPE, bytes);
  await runDocker(
    env,
    ManifestStore.use((store) =>
      store.put({
        repository,
        reference: tags[0] ?? digest,
        digest,
        bytes,
        manifest,
        tags,
        credentialId: null,
        userAgent: null,
      }),
    ),
  );
  return digest;
}

/**
 * Same as {@link put} but resolves the typed failure.
 */
async function putFailure(env: Env, repository: string, body: unknown) {
  const bytes = encoder.encode(JSON.stringify(body));
  const digest = await runDocker(env, digestBytes(bytes));
  const manifest = parseManifestPayload(MANIFEST_TYPE, bytes);
  return runDockerFailure(
    env,
    ManifestStore.use((store) =>
      store.put({
        repository,
        reference: 'latest',
        digest,
        bytes,
        manifest,
        tags: ['latest'],
        credentialId: null,
        userAgent: null,
      }),
    ),
  );
}

/**
 * Lists the manifest objects stored for one digest.
 */
async function manifestObjects(repository: string, digest: string): Promise<Array<string>> {
  const listed = await testEnv.BUCKET.list({ prefix: `docker/manifests/${repository}/${digest}` });
  return listed.objects.map((object) => object.key);
}

/**
 * Reads the object key a manifest row points at.
 */
async function rowKey(repository: string, digest: string): Promise<string | undefined> {
  const row = await testEnv.DB.prepare(
    'SELECT r2_key FROM docker_manifests WHERE repository_name = ? AND digest = ?',
  )
    .bind(repository, digest)
    .first<{ r2_key: string }>();
  return row?.r2_key;
}

/**
 * The keys among `keys` that wait in the object deletion queue, sorted.
 */
async function queuedKeys(keys: Array<string>): Promise<Array<string>> {
  const rows = await testEnv.DB.prepare(
    `SELECT object_key FROM docker_object_deletions WHERE object_key IN (${keys.map(() => '?').join(', ')}) ORDER BY object_key`,
  )
    .bind(...keys)
    .all<{ object_key: string }>();
  return rows.results.map((row) => row.object_key);
}

/**
 * A cleanup run time past the grace period queued objects wait for, in Unix seconds.
 */
function afterGrace(): number {
  return Math.floor(Date.now() / 1000) + 2 * 60 * 60;
}

/**
 * Reads a resolved manifest row's R2 text, asserting the row exists.
 */
async function readManifestText(row: ManifestRow | null): Promise<string | null> {
  if (row === null) {
    throw new Error('expected resolved manifest row');
  }

  const object = await runDocker(
    testEnv,
    ManifestStore.use((store) => store.readObject(row)),
  );
  return object === null ? null : await object.text();
}

/**
 * Wraps D1 so `batch` runs `before` first and then, once, fails: a lost reply or a refused write.
 */
function failingBatch(before: () => Promise<void>): Env {
  let failed = false;
  const db = overrideD1(testEnv.DB, {
    batch: async <T = unknown>(statements: Array<D1PreparedStatement>) => {
      if (!failed) {
        failed = true;
        await before();
        throw new Error('injected D1 batch failure');
      }

      return testEnv.DB.batch<T>(statements);
    },
  });
  return { ...testEnv, DB: db };
}

/**
 * Wraps D1 so a statement containing `marker` runs `hook` after it returned its rows.
 */
function withHook(marker: string, hook: () => Promise<void>, extra: Partial<Env> = {}): Env {
  const db = overrideD1(testEnv.DB, {
    prepare: (sql: string) => {
      const statement = testEnv.DB.prepare(sql);
      if (!sql.includes(marker)) {
        return statement;
      }

      const wrap = (current: D1PreparedStatement): D1PreparedStatement =>
        wrapD1Statement(current, {
          onBind: (bound) => wrap(bound),
          after: async () => {
            await hook();
          },
        });
      return wrap(statement);
    },
  });
  return { ...testEnv, ...extra, DB: db };
}

describe('Docker manifest storage', () => {
  beforeAll(applyDockerTestMigrations);

  it('gives every write its own object and deletes the one a re-push replaces', async () => {
    const config = await seedBlob('gen/replace', 'gen replace config');
    const layer = await seedBlob('gen/replace', 'gen replace layer');
    const body = imageManifest(config, layer);
    const digest = await put(testEnv, 'gen/replace', body);
    const first = await rowKey('gen/replace', digest);
    await put(testEnv, 'gen/replace', body);
    const second = await rowKey('gen/replace', digest);

    expect(first).toMatch(new RegExp(`^docker/manifests/gen/replace/${digest}/[0-9a-f-]+\\.json$`));
    expect(second).not.toBe(first);
    // The replaced object is queued, not deleted inline; the live one is not queued.
    await expect(queuedKeys([first ?? '', second ?? ''])).resolves.toEqual([first]);
    await expect(manifestObjects('gen/replace', digest)).resolves.toEqual(
      [first ?? '', second ?? ''].toSorted((left, right) => left.localeCompare(right)),
    );

    await runDocker(testEnv, runDockerCleanup(afterGrace()));

    await expect(manifestObjects('gen/replace', digest)).resolves.toEqual([second]);
    // The tombstone outlives every permitted writer plus the deletion grace.
    await runDocker(
      testEnv,
      runDockerCleanup(afterGrace() + MAX_OBJECT_WRITER_SECONDS + 60 * 60 + 1),
    );
    await expect(queuedKeys([first ?? ''])).resolves.toEqual([]);
  });

  it('keeps serving a pull that resolved the old row while a re-push replaces its object', async () => {
    const config = await seedBlob('gen/reader', 'gen reader config');
    const layer = await seedBlob('gen/reader', 'gen reader layer');
    const body = imageManifest(config, layer);
    const digest = await put(testEnv, 'gen/reader', body);
    const resolve = () =>
      runDocker(
        testEnv,
        ManifestStore.use((store) =>
          store.resolve('gen/reader', { type: 'digest', value: digest }),
        ),
      );
    // A pull resolves the row, then a CI job re-pushes the same manifest before the pull reads
    // the object.
    const held = await resolve();

    await put(testEnv, 'gen/reader', body);
    await runDocker(testEnv, runDockerCleanup());

    await expect(readManifestText(held)).resolves.toBe(JSON.stringify(body));
    const current = await resolve();
    await expect(readManifestText(current)).resolves.toBe(JSON.stringify(body));
    // Only after the grace period does the cleanup delete the replaced object.
    await runDocker(testEnv, runDockerCleanup(afterGrace()));
    await expect(readManifestText(held)).resolves.toBeNull();
    await expect(readManifestText(current)).resolves.toBe(JSON.stringify(body));
  });

  it('leaves the object of a push that died before its batch queued, and the cleanup deletes it', async () => {
    const config = await seedBlob('gen/crash', 'gen crash config');
    const layer = await seedBlob('gen/crash', 'gen crash layer');
    const body = imageManifest(config, layer);
    const bytes = encoder.encode(JSON.stringify(body));
    const digest = await runDocker(testEnv, digestBytes(bytes));
    // The batch never commits and the failed push cannot delete its object either.
    const failing = spyOnR2(
      failingBatch(async () => undefined),
      { failDelete: (keys) => keys.some((key) => key.startsWith('docker/manifests/gen/crash/')) },
    );
    await putFailure(failing.env, 'gen/crash', body);

    const [stray] = await manifestObjects('gen/crash', digest);
    expect(stray).toBeDefined();
    await expect(rowKey('gen/crash', digest)).resolves.toBeUndefined();
    await expect(queuedKeys([stray ?? ''])).resolves.toEqual([stray]);
    // Within the grace period the key may still belong to a push in flight.
    await runDocker(testEnv, runDockerCleanup());
    await expect(manifestObjects('gen/crash', digest)).resolves.toEqual([stray]);

    await runDocker(testEnv, runDockerCleanup(afterGrace()));

    await expect(manifestObjects('gen/crash', digest)).resolves.toEqual([]);
    await expect(queuedKeys([stray ?? ''])).resolves.toEqual([stray]);
    await runDocker(
      testEnv,
      runDockerCleanup(afterGrace() + MAX_OBJECT_WRITER_SECONDS + 60 * 60 + 1),
    );
    await expect(queuedKeys([stray ?? ''])).resolves.toEqual([]);
  });

  it('never drains the queued key of a push that is still in flight', async () => {
    const config = await seedBlob('gen/inflight', 'gen inflight config');
    const layer = await seedBlob('gen/inflight', 'gen inflight layer');
    const body = imageManifest(config, layer);
    // A scheduled cleanup runs after the object is written and before the push publishes it.
    const bucket = overrideR2(testEnv.BUCKET, {
      put: async (key, value) => {
        const object = await testEnv.BUCKET.put(key, value);
        if (key.startsWith('docker/manifests/gen/inflight/')) {
          await runDocker({ ...testEnv, DOCKER_ENABLE_DELETE: 'true' }, runDockerCleanup());
        }

        return object;
      },
    });
    const digest = await put({ ...testEnv, BUCKET: bucket }, 'gen/inflight', body);
    const key = await rowKey('gen/inflight', digest);
    await expect(testEnv.BUCKET.get(key ?? '').then((object) => object?.text())).resolves.toBe(
      JSON.stringify(body),
    );
    await expect(queuedKeys([key ?? ''])).resolves.toEqual([]);
  });

  it('keeps the object of a successful push when another push of the same manifest fails', async () => {
    const config = await seedBlob('gen/failed', 'gen failed config');
    const layer = await seedBlob('gen/failed', 'gen failed layer');
    const body = imageManifest(config, layer);
    const bytes = encoder.encode(JSON.stringify(body));
    const digest = await runDocker(testEnv, digestBytes(bytes));
    // A second push stores its object, then loses its batch; a first push finishes in between.
    const racing = failingBatch(async () => {
      await put(testEnv, 'gen/failed', body);
    });
    await putFailure(racing, 'gen/failed', body);

    const key = await rowKey('gen/failed', digest);
    expect(key).toBeDefined();
    await expect(manifestObjects('gen/failed', digest)).resolves.toEqual([key]);
    await expect(testEnv.BUCKET.get(key ?? '').then((object) => object?.text())).resolves.toBe(
      JSON.stringify(body),
    );
  });

  it('keeps a re-pushed manifest whose object an interleaved garbage collection would have deleted', async () => {
    const config = await seedBlob('gen/gc', 'gen gc config');
    const layer = await seedBlob('gen/gc', 'gen gc layer');
    const body = imageManifest(config, layer);
    const digest = await put(testEnv, 'gen/gc', body);
    await testEnv.DB.prepare('UPDATE docker_manifests SET deleted_at = 1 WHERE repository_name = ?')
      .bind('gen/gc')
      .run();
    // The purge removed the row and queued its object; a re-push lands before the object is
    // deleted.
    let repushed = false;
    const racing = withHook(
      'SELECT d.object_key, d.upload_id FROM docker_object_deletions',
      async () => {
        if (!repushed) {
          repushed = true;
          await put(testEnv, 'gen/gc', body);
        }
      },
      { DOCKER_ENABLE_DELETE: 'true' },
    );
    await runDocker(racing, runDockerCleanup(afterGrace()));

    const key = await rowKey('gen/gc', digest);
    expect(key).toBeDefined();
    await expect(testEnv.BUCKET.get(key ?? '').then((object) => object?.text())).resolves.toBe(
      JSON.stringify(body),
    );
    await expect(manifestObjects('gen/gc', digest)).resolves.toEqual([key]);
  });

  it('refuses to publish a manifest whose blob link vanished after validation', async () => {
    const config = await seedBlob('gen/vanish', 'gen vanish config');
    const layer = await seedBlob('gen/vanish', 'gen vanish layer');
    const credential = await seedDockerCredential('manifest-vanish', {
      scopes: [
        { action: 'pull', target: 'gen/vanish' },
        { action: 'push', target: 'gen/vanish' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:gen/vanish:pull,push']);
    // Garbage collection unlinks the layer right after the route checked it.
    const racing = withHook('SELECT blob_digest', async () => {
      await testEnv.DB.prepare(
        'DELETE FROM docker_repository_blobs WHERE repository_name = ? AND blob_digest = ?',
      )
        .bind('gen/vanish', layer)
        .run();
    });
    const body = JSON.stringify(imageManifest(config, layer));
    const response = await fetchDocker(
      '/v2/gen/vanish/manifests/latest',
      { method: 'PUT', headers: { ...headers, 'Content-Type': MANIFEST_TYPE }, body },
      { DB: racing.DB },
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      errors: [{ code: 'MANIFEST_BLOB_UNKNOWN', detail: [layer] }],
    });
    await expect(
      testEnv.DB.prepare(
        "SELECT COUNT(*) AS count FROM docker_manifests WHERE repository_name = 'gen/vanish'",
      ).first(),
    ).resolves.toEqual({ count: 0 });
    const objects = await testEnv.BUCKET.list({ prefix: 'docker/manifests/gen/vanish/' });
    expect(objects.objects).toEqual([]);
  });

  it('refuses to publish an index whose child manifest was deleted after validation', async () => {
    const config = await seedBlob('gen/orphan-child', 'gen orphan child config');
    const layer = await seedBlob('gen/orphan-child', 'gen orphan child layer');
    const child = await put(testEnv, 'gen/orphan-child', imageManifest(config, layer), ['child']);
    const credential = await seedDockerCredential('manifest-orphan-child', {
      scopes: [
        { action: 'pull', target: 'gen/orphan-child' },
        { action: 'push', target: 'gen/orphan-child' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:gen/orphan-child:pull,push']);
    // A delete soft-deletes the child right after the route checked it.
    const racing = withHook('SELECT digest', async () => {
      await testEnv.DB.prepare(
        'UPDATE docker_manifests SET deleted_at = unixepoch() WHERE repository_name = ? AND digest = ?',
      )
        .bind('gen/orphan-child', child)
        .run();
    });
    const index = JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [{ mediaType: MANIFEST_TYPE, digest: child, size: 100 }],
    });
    const response = await fetchDocker(
      '/v2/gen/orphan-child/manifests/index',
      {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.index.v1+json' },
        body: index,
      },
      { DB: racing.DB },
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      errors: [{ code: 'MANIFEST_BLOB_UNKNOWN', detail: [child] }],
    });
    await expect(
      testEnv.DB.prepare(
        "SELECT COUNT(*) AS count FROM docker_manifests WHERE repository_name = 'gen/orphan-child' AND digest <> ?",
      )
        .bind(child)
        .first(),
    ).resolves.toEqual({ count: 0 });
    await expect(
      testEnv.DB.prepare(
        "SELECT COUNT(*) AS count FROM docker_tags WHERE repository_name = 'gen/orphan-child' AND tag = 'index'",
      ).first(),
    ).resolves.toEqual({ count: 0 });
  });

  it('stores the OCI minimal artifact whose config and layer are the same empty blob', async () => {
    const empty = await seedBlob('gen/minimal', '{}');
    const body = {
      schemaVersion: 2,
      mediaType: MANIFEST_TYPE,
      artifactType: 'application/vnd.example+type',
      config: { mediaType: 'application/vnd.oci.empty.v1+json', digest: empty, size: 2 },
      layers: [{ mediaType: 'application/vnd.oci.empty.v1+json', digest: empty, size: 2 }],
    };
    const digest = await put(testEnv, 'gen/minimal', body);
    const rows = await testEnv.DB.prepare(
      'SELECT purpose, position FROM docker_manifest_descriptors WHERE repository_name = ? AND manifest_digest = ? ORDER BY purpose',
    )
      .bind('gen/minimal', digest)
      .all();
    expect(rows.results).toEqual([
      { purpose: 'config', position: 0 },
      { purpose: 'layer', position: 0 },
    ]);
  });

  it('stores an index whose subject is also its first child', async () => {
    const config = await seedBlob('gen/subject', 'gen subject config');
    const layer = await seedBlob('gen/subject', 'gen subject layer');
    const childDigest = await put(testEnv, 'gen/subject', imageManifest(config, layer), ['child']);
    const index = {
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [{ mediaType: MANIFEST_TYPE, digest: childDigest, size: 100 }],
      subject: { mediaType: MANIFEST_TYPE, digest: childDigest, size: 100 },
    };
    const bytes = encoder.encode(JSON.stringify(index));
    const digest = await runDocker(testEnv, digestBytes(bytes));

    await runDocker(
      testEnv,
      ManifestStore.use((store) =>
        store.put({
          repository: 'gen/subject',
          reference: 'index',
          digest,
          bytes,
          manifest: parseManifestPayload('application/vnd.oci.image.index.v1+json', bytes),
          tags: ['index'],
          credentialId: null,
          userAgent: null,
        }),
      ),
    );

    await expect(
      testEnv.DB.prepare(
        'SELECT COUNT(*) AS count FROM docker_manifest_descriptors WHERE manifest_digest = ?',
      )
        .bind(digest)
        .first(),
    ).resolves.toEqual({ count: 2 });
  });
});

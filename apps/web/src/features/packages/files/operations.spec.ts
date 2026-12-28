import type { Env } from '@/server/env.server.ts';
import type { RegistryManagementFixture } from '@/test/test-utils.ts';

import {
  layerTestObjectStorage,
  makeTestR2ObjectBody,
  runTest,
  testAdmin,
  testLayer,
} from '@/test/runtime.ts';
import {
  createRegistryManagementFixture,
  seedPackageVersion,
  seedRegistryPackage,
} from '@/test/test-utils.ts';
import { it as effectIt } from '@effect/vitest';
import { runSql } from '@tarlane/db/test/client';
import { MAX_UNPACKED_TARBALL_BYTES } from '@tarlane/npm';
import { StorageError } from '@tarlane/storage';
import { Deferred, Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import {
  browsePackageFilesHandler,
  getPackageDownloadsHandler,
  listPackageFilesHandler,
  readPackageFileHandler,
} from './operations.server.ts';

type BucketGet = (key: string) => Promise<R2ObjectBody | null>;
type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

describe('package file functions', () => {
  let fixture: RegistryManagementFixture;
  let bucketGet: ReturnType<typeof vi.fn<BucketGet>>;
  let env: Partial<Env> = {};

  const context = (user: typeof testAdmin | null) => ({
    db: fixture.db,
    user,
    storage: layerTestObjectStorage({
      get: (key) =>
        Effect.tryPromise({
          try: () => bucketGet(key),
          catch: (cause) => new StorageError({ operation: 'get', key, cause }),
        }),
    }),
    env,
  });
  const listPackageFiles = (input: { data: unknown }, user: typeof testAdmin | null = testAdmin) =>
    runTest(listPackageFilesHandler(input.data), context(user));
  const readPackageFile = (input: { data: unknown }, user: typeof testAdmin | null = testAdmin) =>
    runTest(readPackageFileHandler(input.data), context(user));
  const browsePackageFiles = (
    input: { data: unknown },
    user: typeof testAdmin | null = testAdmin,
  ) => runTest(browsePackageFilesHandler(input.data), context(user));
  const getPackageDownloads = (
    input: { data: unknown },
    user: typeof testAdmin | null = testAdmin,
  ) => runTest(getPackageDownloadsHandler(input.data), context(user));

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    env = {};
    await seedRegistryPackage(fixture.db);
    await seedPackageVersion(fixture.db, '1.0.0');
    await runSql(
      fixture.db`INSERT INTO "npm_attachments" ${fixture.db.insert({
        id: 'att_1',
        packageName: '@acme/widget',
        version: '1.0.0',
        kind: 'tarball',
        attachmentName: 'widget-1.0.0.tgz',
        contentType: 'application/octet-stream',
        r2Key: 'packages/widget-1.0.0.tgz',
        length: 1,
        sha1: 'x',
        sha512Integrity: 'sha512-x',
      })}`,
    );
    const tarball = await gzip(
      tarOf({ 'index.js': 'export default 1;\n', 'logo.png': '\u0089PNG\u0000ÿþ' }),
    );
    bucketGet = vi.fn<BucketGet>(async (key) =>
      key === 'packages/widget-1.0.0.tgz' ? makeTestR2ObjectBody(key, tarball) : null,
    );
  });

  afterEach(() => {
    fixture.close();
    vi.unstubAllGlobals();
  });

  it('lists files and reads text, treating invalid UTF-8 as binary', async () => {
    const files = await listPackageFiles({
      data: { packageName: '@acme/widget', version: '1.0.0' },
    });
    const text = await readPackageFile({
      data: { packageName: '@acme/widget', version: '1.0.0', path: 'index.js' },
    });
    const binary = await readPackageFile({
      data: { packageName: '@acme/widget', version: '1.0.0', path: 'logo.png' },
    });
    const missing = await listPackageFiles({
      data: { packageName: '@acme/widget', version: '9.9.9' },
    });

    expect(files?.map((file) => file.path)).toEqual(['index.js', 'logo.png']);
    expect(text).toEqual({
      path: 'index.js',
      size: 18,
      text: 'export default 1;\n',
      truncated: false,
    });
    expect(binary?.text).toBeNull();
    expect(missing).toBeNull();
  });

  it('reports downloads as not configured without Analytics Engine credentials', async () => {
    await expect(getPackageDownloads({ data: { packageName: '@acme/widget' } })).resolves.toEqual({
      configured: false,
    });
  });

  it('rejects injection payloads in the package name before any query', async () => {
    env = {
      CLOUDFLARE_ACCOUNT_ID: 'acct',
      ANALYTICS_API_TOKEN: 'token',
      DOWNLOADS_DATASET: 'dl',
    };
    const fetchMock = vi.fn<FetchFn>();
    vi.stubGlobal('fetch', fetchMock);

    await Promise.all(
      [String.raw`x\' OR 1=1 --`, "a' OR '1'='1", 'a b', '@scope', '../etc', 'a/b/c'].map(
        (packageName) =>
          expect(getPackageDownloads({ data: { packageName } })).rejects.toThrow(
            'Enter a valid npm package name.',
          ),
      ),
    );

    await expect(
      listPackageFiles({ data: { packageName: String.raw`x\'`, version: '1.0.0' } }),
    ).rejects.toThrow('Enter a valid npm package name.');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sums the last week and month from Analytics Engine', async () => {
    env = {
      CLOUDFLARE_ACCOUNT_ID: 'acct',
      ANALYTICS_API_TOKEN: 'token',
      DOWNLOADS_DATASET: 'dl',
    };
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    vi.stubGlobal(
      'fetch',
      vi.fn<FetchFn>(async () =>
        Response.json({ data: [{ day: `${yesterday} 00:00:00`, downloads: 12 }] }),
      ),
    );

    await expect(
      getPackageDownloads({ data: { packageName: '@acme/widget' } }),
    ).resolves.toMatchObject({
      configured: true,
      available: true,
      lastWeek: 12,
      lastMonth: 12,
    });
  });

  it('trims and normalizes the package name and version', async () => {
    const files = await listPackageFiles({
      data: { packageName: '  @acme/widget ', version: ' 1.0.0 ' },
    });
    expect(files?.map((file) => file.path)).toEqual(['index.js', 'logo.png']);
  });

  it('redirects anonymous requests before any query or fetch', async () => {
    env = {
      CLOUDFLARE_ACCOUNT_ID: 'acct',
      ANALYTICS_API_TOKEN: 'token',
      DOWNLOADS_DATASET: 'dl',
    };
    const fetchMock = vi.fn<FetchFn>();
    vi.stubGlobal('fetch', fetchMock);
    const statementsBefore = fixture.sqlStatements.length;
    const data = { packageName: '@acme/widget', version: '1.0.0', path: 'index.js' };
    await expect(listPackageFiles({ data }, null)).rejects.toMatchObject({
      options: { to: '/login' },
    });
    await expect(readPackageFile({ data }, null)).rejects.toMatchObject({
      options: { to: '/login' },
    });
    await expect(getPackageDownloads({ data }, null)).rejects.toMatchObject({
      options: { to: '/login' },
    });
    expect(fixture.sqlStatements).toHaveLength(statementsBefore);
    expect(bucketGet).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('treats an unreadable tarball as missing', async () => {
    bucketGet.mockResolvedValue(makeTestR2ObjectBody('packages/widget-1.0.0.tgz', 'nope'));

    await expect(
      listPackageFiles({ data: { packageName: '@acme/widget', version: '1.0.0' } }),
    ).resolves.toBeNull();
  });

  effectIt.effect('gives up on download counts after five seconds', () =>
    Effect.gen(function* () {
      const called = yield* Deferred.make<void>();
      const pending = Promise.withResolvers<Response>();
      vi.stubGlobal(
        'fetch',
        vi.fn<FetchFn>(() => {
          Deferred.doneUnsafe(called, Effect.void);
          return pending.promise;
        }),
      );
      const waiting = yield* getPackageDownloadsHandler({ packageName: '@acme/widget' }).pipe(
        Effect.provide(
          testLayer({
            db: fixture.db,
            env: {
              CLOUDFLARE_ACCOUNT_ID: 'acct',
              ANALYTICS_API_TOKEN: 'token',
              DOWNLOADS_DATASET: 'dl',
            },
          }),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(called);
      yield* TestClock.adjust('5 seconds');

      expect(yield* Fiber.join(waiting)).toMatchObject({ configured: true, available: false });
    }),
  );

  it('degrades to unavailable downloads when Analytics Engine fails', async () => {
    env = {
      CLOUDFLARE_ACCOUNT_ID: 'acct',
      ANALYTICS_API_TOKEN: 'token',
      DOWNLOADS_DATASET: 'dl',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn<FetchFn>(async () => new Response('boom', { status: 500 })),
    );

    await expect(getPackageDownloads({ data: { packageName: '@acme/widget' } })).resolves.toEqual({
      configured: true,
      available: false,
      lastWeek: 0,
      lastMonth: 0,
      days: [],
    });

    vi.stubGlobal(
      'fetch',
      vi.fn<FetchFn>(async () => {
        throw new Error('offline');
      }),
    );
    await expect(
      getPackageDownloads({ data: { packageName: '@acme/widget' } }),
    ).resolves.toMatchObject({
      available: false,
    });
  });

  it('sends the Analytics Engine query with the bearer token', async () => {
    env = {
      CLOUDFLARE_ACCOUNT_ID: 'acct',
      ANALYTICS_API_TOKEN: 'token',
      DOWNLOADS_DATASET: 'dl',
    };
    const fetchMock = vi.fn<FetchFn>(async () => Response.json({ data: [] }));
    vi.stubGlobal('fetch', fetchMock);

    await getPackageDownloads({ data: { packageName: '@acme/widget' } });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/acct/analytics_engine/sql');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer token');
  });

  it('streams object.body without calling arrayBuffer and rejects oversized R2 objects', async () => {
    const tarball = await gzip(tarOf({ 'index.js': 'export const ok = true;\n' }));
    const arrayBufferSpy = vi.fn<() => Promise<ArrayBuffer>>(async () => {
      throw new Error('arrayBuffer must not be called');
    });
    bucketGet.mockImplementation(async (key) => {
      const object = makeTestR2ObjectBody(key, tarball);
      return Object.assign(object, { arrayBuffer: arrayBufferSpy });
    });

    const listed = await listPackageFiles({
      data: { packageName: '@acme/widget', version: '1.0.0' },
    });
    const content = await readPackageFile({
      data: { packageName: '@acme/widget', version: '1.0.0', path: 'index.js' },
    });

    expect(arrayBufferSpy).not.toHaveBeenCalled();
    expect(listed?.map((item) => item.path)).toEqual(['index.js']);
    expect(content?.text).toBe('export const ok = true;\n');

    // Oversized object is rejected before streaming and its body is cancelled.
    const cancelSpy = vi.fn<() => Promise<void>>(async () => undefined);
    const oversized = makeTestR2ObjectBody('packages/widget-1.0.0.tgz', tarball);
    const oversizedBody = oversized.body;
    Object.defineProperty(oversizedBody, 'cancel', { value: cancelSpy });
    Object.defineProperty(oversized, 'size', { value: MAX_UNPACKED_TARBALL_BYTES + 1 });
    bucketGet.mockResolvedValue(oversized);

    await expect(
      listPackageFiles({ data: { packageName: '@acme/widget', version: '1.0.0' } }),
    ).resolves.toBeNull();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it('browses listing and file preview sequentially without concurrent tarball reads', async () => {
    const tarball = await gzip(tarOf({ 'index.js': 'export default 42;\n' }));
    let inFlight = 0;
    let maxInFlight = 0;
    bucketGet.mockImplementation(async (key) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const object = makeTestR2ObjectBody(key, tarball);
      const reader = object.body.getReader();
      let finished = false;
      const finish = () => {
        if (!finished) {
          finished = true;
          inFlight -= 1;
        }
      };
      const wrappedBody = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) {
            reader.releaseLock();
            finish();
            controller.close();
            return;
          }

          controller.enqueue(value);
        },
        async cancel(reason) {
          await reader.cancel(reason).catch(() => undefined);
          reader.releaseLock();
          finish();
        },
      });
      Object.defineProperty(object, 'body', { value: wrappedBody });
      return object;
    });

    const result = await browsePackageFiles({
      data: { packageName: '@acme/widget', version: '1.0.0', path: 'index.js' },
    });
    expect(maxInFlight).toBe(1);
    expect(result.entries?.map((entry) => entry.path)).toEqual(['index.js']);
    expect(result.contents?.text).toBe('export default 42;\n');

    // Missing file skips the second R2 read altogether.
    bucketGet.mockClear();
    const missing = await browsePackageFiles({
      data: { packageName: '@acme/widget', version: '1.0.0', path: 'does-not-exist.js' },
    });
    expect(bucketGet).toHaveBeenCalledTimes(1);
    expect(missing.contents).toBeNull();
  });

  it('resolves duplicate tar paths last-wins and prevents directories from shadowing files', async () => {
    const crafted = await gzip(
      tarEntries([
        { path: 'index.js', type: 'file', content: 'benign decoy\n' },
        { path: 'index.js', type: 'file', content: 'real payload\n' },
        { path: 'shadowed.js', type: 'directory', content: '' },
        { path: 'shadowed.js', type: 'file', content: 'hidden after dir\n' },
        { path: 'after.js', type: 'file', content: 'file before dir\n' },
        { path: 'after.js', type: 'directory', content: '' },
      ]),
    );
    bucketGet.mockImplementation(async (key) => makeTestR2ObjectBody(key, crafted));

    const listed = await listPackageFiles({
      data: { packageName: '@acme/widget', version: '1.0.0' },
    });
    const indexFile = await readPackageFile({
      data: { packageName: '@acme/widget', version: '1.0.0', path: 'index.js' },
    });
    const shadowedFile = await readPackageFile({
      data: { packageName: '@acme/widget', version: '1.0.0', path: 'shadowed.js' },
    });
    const afterFile = await readPackageFile({
      data: { packageName: '@acme/widget', version: '1.0.0', path: 'after.js' },
    });

    expect(listed).toEqual([
      { path: 'index.js', type: 'file', size: 'real payload\n'.length },
      { path: 'shadowed.js', type: 'file', size: 'hidden after dir\n'.length },
      { path: 'after.js', type: 'file', size: 'file before dir\n'.length },
    ]);
    expect(indexFile?.text).toBe('real payload\n');
    expect(shadowedFile?.text).toBe('hidden after dir\n');
    expect(afterFile?.text).toBe('file before dir\n');
  });
});

/**
 * Builds an uncompressed tar from explicit entries so tests can include duplicate paths and
 * directory entries. Content strings are written as Latin-1 bytes so tests can include non-UTF-8
 * data.
 */
function tarEntries(
  items: ReadonlyArray<{ path: string; type: 'file' | 'directory'; content: string }>,
): Uint8Array {
  const parts: Array<Uint8Array> = [];
  for (const item of items) {
    const data = Uint8Array.from(item.content, (char) => char.charCodeAt(0));
    const header = new Uint8Array(512);
    header.set(new TextEncoder().encode(`package/${item.path}`), 0);
    header.set(new TextEncoder().encode(`${data.byteLength.toString(8).padStart(11, '0')}\0`), 124);
    header.set(new TextEncoder().encode(item.type === 'directory' ? '5' : '0'), 156);
    header.fill(32, 148, 156);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.set(new TextEncoder().encode(`${checksum.toString(8).padStart(6, '0')}\0 `), 148);
    parts.push(header, data, new Uint8Array((512 - (data.byteLength % 512)) % 512));
  }

  parts.push(new Uint8Array(1024));
  const out = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }

  return out;
}

/**
 * Builds an uncompressed tar of files with a `package/` prefix.
 */
function tarOf(files: Record<string, string>): Uint8Array {
  return tarEntries(
    Object.entries(files).map(([path, content]) => ({ path, type: 'file', content })),
  );
}

/**
 * Gzips bytes.
 */
async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(
    await new Response(
      new Blob([bytes.slice()]).stream().pipeThrough(new CompressionStream('gzip')),
    ).arrayBuffer(),
  );
}

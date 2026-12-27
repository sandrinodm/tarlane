import { parsePackageName } from '@tarlane/npm';
import { ObjectStorage } from '@tarlane/storage';
import { applyD1Migrations } from 'cloudflare:test';
import { Effect } from 'effect';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { makeRequestAuth, RequestAuth } from '../../auth/tokens.ts';
import { listVersionFiles, readVersionFile } from '../../packages/files.ts';
import { packageArchive } from '../../test/archive.ts';
import { testEnv } from '../../test/env.ts';
import { get, publishDocument, put, seedToken, withTarball } from '../../test/npm-fixtures.ts';
import { fetchWithRegistryAuthDisabled, registryAuthHeaders } from '../../test/registry-auth.ts';
import { runRegistry } from '../../test/run.ts';
import { inlineDisposition } from './index.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe('file browser', () => {
  it('lists and serves the files of a published version', async () => {
    const admin = await seedToken('files');
    const packageName = `browsable-${crypto.randomUUID()}`;
    const tarball = packageArchive(packageName, '1.0.0', {
      'lib/index.js': 'module.exports = 42;\n',
      'README.md': '# Browsable\n',
    });
    await put(admin, packageName, withTarball(publishDocument(packageName, '1.0.0'), tarball));

    const listing = await get(admin, `/${packageName}/1.0.0/files`);
    const byTag = await get(admin, `/${packageName}/latest/files`);
    const file = await get(admin, `/${packageName}/1.0.0/files/lib/index.js`);
    const missing = await get(admin, `/${packageName}/1.0.0/files/lib/missing.js`);
    const packument = await (await get(admin, `/${packageName}`)).json<{ readme?: string }>();

    expect(listing.status).toBe(200);
    expect(listing.headers.get('Cache-Control')).toContain('immutable');
    await expect(listing.json()).resolves.toMatchObject({
      version: '1.0.0',
      files: expect.arrayContaining([
        expect.objectContaining({ path: 'lib/index.js', type: 'file', size: 21 }),
        expect.objectContaining({ path: 'README.md', type: 'file' }),
      ]),
    });
    expect(byTag.headers.get('Cache-Control')).not.toContain('immutable');
    expect(file.headers.get('Content-Type')).toBe('text/javascript; charset=utf-8');
    expect(file.headers.get('X-Content-Type-Options')).toBe('nosniff');
    await expect(file.text()).resolves.toBe('module.exports = 42;\n');
    expect(missing.status).toBe(404);
    expect(packument.readme).toBe('# Browsable\n');
  });

  it('marks packages that ship a root binding.gyp as having an install script', async () => {
    const admin = await seedToken('files-gyp');
    const packageName = `native-${crypto.randomUUID()}`;
    const tarball = packageArchive(packageName, '1.0.0', { 'binding.gyp': '{}' });
    await put(admin, packageName, withTarball(publishDocument(packageName, '1.0.0'), tarball));

    const abbreviated = await (
      await get(admin, `/${packageName}`, { Accept: 'application/vnd.npm.install-v1+json' })
    ).json<{ versions: Record<string, { hasInstallScript?: boolean }> }>();
    expect(abbreviated.versions['1.0.0']?.hasInstallScript).toBe(true);
  });
});

describe('file names in Content-Disposition', () => {
  it('serves a file with a Unicode name using an ASCII fallback and filename*', async () => {
    const admin = await seedToken('files-unicode');
    const packageName = `unicode-${crypto.randomUUID()}`;
    const tarball = packageArchive(packageName, '1.0.0', {
      '中文.txt': 'hello',
      'ok.txt': 'ok',
    });
    await put(admin, packageName, withTarball(publishDocument(packageName, '1.0.0'), tarball));

    const unicode = await get(
      admin,
      `/${packageName}/1.0.0/files/${encodeURIComponent('中文.txt')}`,
    );
    const plain = await get(admin, `/${packageName}/1.0.0/files/ok.txt`);

    expect(unicode.status).toBe(200);
    expect(unicode.headers.get('Content-Disposition')).toBe(
      `inline; filename="__.txt"; filename*=UTF-8''%E4%B8%AD%E6%96%87.txt`,
    );
    await expect(unicode.text()).resolves.toBe('hello');
    expect(plain.headers.get('Content-Disposition')).toBe('inline; filename="ok.txt"');
  });
});

describe('inlineDisposition', () => {
  it('drops quotes and escapes characters outside attr-char', () => {
    expect(inlineDisposition('a"b.txt')).toBe('inline; filename="ab.txt"');
    expect(inlineDisposition("it's (x)\u0001é.txt")).toBe(
      `inline; filename="it's (x)__.txt"; filename*=UTF-8''it%27s%20%28x%29%01%C3%A9.txt`,
    );
  });
});

describe('file route segment boundaries', () => {
  it.each(['files', '@files/files'])('serves nested files for %s', async (packageName) => {
    const admin = await seedToken(`file-boundary-${crypto.randomUUID()}`);
    if (packageName.startsWith('@')) {
      await testEnv.DB.prepare(
        'INSERT INTO npm_organizations (id, slug, scope, display_name) VALUES (?, ?, ?, ?)',
      )
        .bind('org-files', 'files', '@files', 'Files')
        .run();
    }

    const tarball = packageArchive(packageName, '1.0.0', {
      'files/nested.txt': 'nested content',
    });
    expect(
      (await put(admin, packageName, withTarball(publishDocument(packageName, '1.0.0'), tarball)))
        .status,
    ).toBe(200);
    const escaped = encodeURIComponent(packageName);
    expect((await get(admin, `/${escaped}/1.0.0/files`)).status).toBe(200);
    const root = await get(admin, `/${escaped}/1.0.0/files/package.json`);
    expect(root.status).toBe(200);
    expect(await root.json()).toEqual({ name: packageName, version: '1.0.0' });
    const nested = await get(admin, `/${escaped}/1.0.0/files/files/nested.txt`);
    expect(nested.status).toBe(200);
    expect(await nested.text()).toBe('nested content');
  });
});

describe('file size limit', () => {
  it('answers 413 for a file above 10 MiB and serves one of exactly 10 MiB', async () => {
    const limit = 10 * 1024 * 1024;
    const admin = await seedToken('files-large');
    const packageName = `large-files-${crypto.randomUUID()}`;
    const tarball = packageArchive(packageName, '1.0.0', {
      'at-limit.txt': 'a'.repeat(limit),
      'above-limit.txt': 'a'.repeat(limit + 1),
    });
    expect(
      (await put(admin, packageName, withTarball(publishDocument(packageName, '1.0.0'), tarball)))
        .status,
    ).toBe(200);
    const above = await get(admin, `/${packageName}/1.0.0/files/above-limit.txt`);
    expect(above.status).toBe(413);
    await expect(above.json()).resolves.toMatchObject({ code: 'E_PAYLOAD_TOO_LARGE' });
    const at = await get(admin, `/${packageName}/1.0.0/files/at-limit.txt`);
    expect(at.status).toBe(200);
    expect((await at.arrayBuffer()).byteLength).toBe(limit);
  });
});

describe('file browsing security regressions', () => {
  it('streams tarballs via object.body without calling object.arrayBuffer', async () => {
    const admin = await seedToken('files-streaming');
    const packageName = `streamed-files-${crypto.randomUUID()}`;
    const tarball = packageArchive(packageName, '1.0.0', {
      'src/main.js': 'export const ok = true;\n',
    });
    expect(
      (await put(admin, packageName, withTarball(publishDocument(packageName, '1.0.0'), tarball)))
        .status,
    ).toBe(200);

    const parsed = parsePackageName(packageName);
    if (parsed === null) {
      throw new Error('expected valid package name');
    }

    const listed = await runRegistry(
      testEnv,
      Effect.gen(function* () {
        const auth = yield* makeRequestAuth(new Request('http://localhost/'));
        return yield* withNoBuffering(listVersionFiles(parsed, '1.0.0')).pipe(
          Effect.provideService(RequestAuth, auth),
        );
      }),
    );
    expect(listed.entries.map((entry) => entry.path)).toEqual(['package.json', 'src/main.js']);

    const read = await runRegistry(
      testEnv,
      Effect.gen(function* () {
        const auth = yield* makeRequestAuth(new Request('http://localhost/'));
        return yield* withNoBuffering(readVersionFile(parsed, '1.0.0', 'src/main.js')).pipe(
          Effect.provideService(RequestAuth, auth),
        );
      }),
    );
    expect(new TextDecoder().decode(read.content ?? new Uint8Array())).toBe(
      'export const ok = true;\n',
    );
  });

  it('resolves duplicate tar entries last-wins in both listing and file reads', async () => {
    const admin = await seedToken('files-dup-entry');
    const packageName = `dup-files-${crypto.randomUUID()}`;
    const duplicateTarball = await buildDuplicateEntryTarball([
      { path: 'package/package.json', content: '{"name":"dup"}' },
      { path: 'package/index.js', content: '// benign\n' },
      { path: 'package/index.js', content: '// actual-extracted-payload\n' },
    ]);
    // Strict publish inspection rejects duplicate entries directly.
    expect(
      (
        await put(
          admin,
          packageName,
          withTarball(publishDocument(packageName, '1.0.0'), duplicateTarball),
        )
      ).status,
    ).toBe(400);

    // Seed a valid version, then replace the stored R2 tarball with a legacy duplicate-entry
    // archive to verify file browsing resolves duplicates last-wins.
    const validTarball = packageArchive(packageName, '1.0.0', {
      'index.js': '// initial\n',
    });
    expect(
      (
        await put(
          admin,
          packageName,
          withTarball(publishDocument(packageName, '1.0.0'), validTarball),
        )
      ).status,
    ).toBe(200);
    const attachment = await testEnv.DB.prepare(
      "SELECT r2_key FROM npm_attachments WHERE package_name = ? AND version = '1.0.0' AND kind = 'tarball'",
    )
      .bind(packageName)
      .first<{ r2_key: string }>();
    expect(attachment).not.toBeNull();
    await testEnv.BUCKET.put(attachment!.r2_key, duplicateTarball);

    const listing = await get(admin, `/${packageName}/1.0.0/files`);
    expect(listing.status).toBe(200);
    const listedBody = await listing.json<{
      files: Array<{ path: string; size: number }>;
    }>();
    expect(listedBody.files.filter((file) => file.path === 'index.js')).toEqual([
      expect.objectContaining({ path: 'index.js', size: '// actual-extracted-payload\n'.length }),
    ]);

    const file = await get(admin, `/${packageName}/1.0.0/files/index.js`);
    expect(file.status).toBe(200);
    await expect(file.text()).resolves.toBe('// actual-extracted-payload\n');
  });

  it('returns identical hide-mode 404 reasons for private and nonexistent packages', async () => {
    const admin = await seedToken('files-hide-admin');
    const reader = await seedToken('files-hide-reader', {
      kind: 'automation',
      ownerRole: 'member',
    });
    const slug = `hidefiles${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
    await testEnv.DB.prepare(
      'INSERT INTO npm_organizations (id, slug, scope, display_name) VALUES (?, ?, ?, ?)',
    )
      .bind(`org-${slug}`, slug, `@${slug}`, slug)
      .run();
    const privatePkg = `@${slug}/secret`;
    const missingPkg = `@${slug}/missing`;
    const doc = { ...publishDocument(privatePkg, '1.0.0'), access: 'restricted' as const };
    expect((await put(admin, privatePkg, doc)).status).toBe(200);

    const hideEnv = { ...testEnv, PRIVATE_NOT_FOUND_MODE: 'hide' as const };
    const suffixes = ['/1.0.0/files', '/1.0.0/files/%zz', '/1.0.0/files/package.json'];
    const pairs = await Promise.all(
      suffixes.map(async (suffix) => {
        const [privateResp, missingResp] = await Promise.all([
          fetchWithRegistryAuthDisabled(hideEnv, `/${encodeURIComponent(privatePkg)}${suffix}`, {
            headers: registryAuthHeaders(reader),
          }),
          fetchWithRegistryAuthDisabled(hideEnv, `/${encodeURIComponent(missingPkg)}${suffix}`, {
            headers: registryAuthHeaders(reader),
          }),
        ]);
        const [privateBody, missingBody] = await Promise.all([
          privateResp.json(),
          missingResp.json(),
        ]);
        return {
          privateStatus: privateResp.status,
          missingStatus: missingResp.status,
          privateBody,
          missingBody,
        };
      }),
    );
    for (const pair of pairs) {
      expect(pair.privateStatus).toBe(404);
      expect(pair.missingStatus).toBe(404);
      expect(pair.missingBody).toEqual(pair.privateBody);
    }
  });
});

/**
 * Wraps `ObjectStorage.get` so any call to `arrayBuffer()` or `bytes()` throws, proving that file
 * browsing streams `object.body` directly.
 */
function withNoBuffering<A, E, R>(
  effect: Effect.Effect<A, E, R | ObjectStorage>,
): Effect.Effect<A, E, R | ObjectStorage> {
  return Effect.gen(function* () {
    const storage = yield* ObjectStorage;
    const noBufferStorage = ObjectStorage.of({
      ...storage,
      get: (key, options) =>
        storage.get(key, options).pipe(
          Effect.tap((object) =>
            Effect.sync(() => {
              if (object === null) {
                return;
              }

              vi.spyOn(object, 'arrayBuffer').mockImplementation(() => {
                throw new Error('object.arrayBuffer() must not be called');
              });
              vi.spyOn(object, 'bytes').mockImplementation(() => {
                throw new Error('object.bytes() must not be called');
              });
            }),
          ),
        ),
    });
    return yield* effect.pipe(Effect.provideService(ObjectStorage, noBufferStorage));
  });
}

/**
 * Builds a gzipped ustar archive preserving duplicate entry paths in order.
 */
async function buildDuplicateEntryTarball(
  entries: ReadonlyArray<{ path: string; content: string }>,
): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const blocks: Array<Uint8Array> = [];
  for (const entry of entries) {
    const body = encoder.encode(entry.content);
    const header = new Uint8Array(512);
    header.set(encoder.encode(entry.path), 0);
    header.set(encoder.encode('0000644\0'), 100);
    header.set(encoder.encode('0000000\0'), 108);
    header.set(encoder.encode('0000000\0'), 116);
    header.set(encoder.encode(`${body.byteLength.toString(8).padStart(11, '0')}\0`), 124);
    header.set(encoder.encode('00000000000\0'), 136);
    header.fill(0x20, 148, 156);
    header[156] = 0x30;
    header.set(encoder.encode('ustar\0'), 257);
    header.set(encoder.encode('00'), 263);
    let checksum = 0;
    for (const byte of header) {
      checksum += byte;
    }

    header.set(encoder.encode(`${checksum.toString(8).padStart(6, '0')}\0 `), 148);
    blocks.push(header);
    const paddedSize = Math.ceil(body.byteLength / 512) * 512;
    const padded = new Uint8Array(paddedSize);
    padded.set(body);
    blocks.push(padded);
  }

  blocks.push(new Uint8Array(1024));
  const total = blocks.reduce((sum, block) => sum + block.byteLength, 0);
  const tar = new Uint8Array(total);
  let offset = 0;
  for (const block of blocks) {
    tar.set(block, offset);
    offset += block.byteLength;
  }

  const stream = new Blob([tar]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

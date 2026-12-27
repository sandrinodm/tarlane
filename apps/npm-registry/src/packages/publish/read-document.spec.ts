import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

import { packageArchive } from '../../test/archive.ts';
import { testEnv } from '../../test/env.ts';
import { publishDocument, seedToken, withTarball } from '../../test/npm-fixtures.ts';
import { fetchWithRegistryAuthDisabled, registryAuthHeaders } from '../../test/registry-auth.ts';
import { parsePublishJson } from './json-stream.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe('streamed npm publish documents', () => {
  it('reads gzip JSON with attachments first, escaped strings, and split input', async () => {
    const token = await seedToken('streamed-publish');
    const name = `streamed-${crypto.randomUUID()}`;
    const filename = `${name}-1.0.0.tgz`;
    const archive = packageArchive(name, '1.0.0', {
      'README.md': 'A readme in the archive',
      'binding.gyp': '{}',
    });
    const { _attachments, ...metadata } = withTarball(publishDocument(name, '1.0.0'), archive);
    const text = JSON.stringify({ _attachments, ...metadata }).replaceAll(
      /"_attachments"|"data"|\//gu,
      (key) =>
        ({
          '"_attachments"': String.raw`"_attachm\u0065nts"`,
          '"data"': String.raw`"d\u0061ta"`,
          '/': String.raw`\/`,
        })[key] ?? key,
    );
    const response = await fetchWithRegistryAuthDisabled(testEnv, `/${name}`, {
      method: 'PUT',
      body: splitStream(text).pipeThrough(new CompressionStream('gzip')),
      headers: {
        ...registryAuthHeaders(token),
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
      },
    });
    expect({ status: response.status, body: await response.text() }).toMatchObject({ status: 200 });

    const tarball = await fetchWithRegistryAuthDisabled(testEnv, `/${name}/-/${filename}`);
    expect(tarball.status).toBe(200);
    await expect(tarball.arrayBuffer()).resolves.toEqual(archive.buffer);

    const packument = await fetchWithRegistryAuthDisabled(testEnv, `/${name}`);
    await expect(packument.json()).resolves.toMatchObject({
      readme: 'A readme in the archive',
      versions: { '1.0.0': { hasInstallScript: true } },
    });
  });

  it.each(['identity', 'gzip'])(
    'rejects streamed %s bodies past the decoded wire limit and removes the temporary object',
    async (encoding) => {
      const token = await seedToken(`stream-limit-${encoding}`);
      const name = `stream-limit-${crypto.randomUUID()}`;
      const { _attachments, ...metadata } = publishDocument(name, '1.0.0');
      const text = `{${JSON.stringify({ _attachments, ...metadata }).slice(1, -1)}${' '.repeat(4096)}}`;
      const input = splitStream(text, 64);
      const body = encoding === 'gzip' ? input.pipeThrough(new CompressionStream('gzip')) : input;
      const response = await fetchWithRegistryAuthDisabled(
        { ...testEnv, MAX_JSON_BODY_BYTES: '1024' },
        `/${name}`,
        {
          method: 'PUT',
          body,
          headers: {
            ...registryAuthHeaders(token),
            'Content-Type': 'application/json',
            'Content-Encoding': encoding,
          },
        },
      );
      expect(response.status).toBe(413);
      await expect(response.json()).resolves.toMatchObject({ code: 'E_PAYLOAD_TOO_LARGE' });
      const staged = await testEnv.BUCKET.list({ prefix: '_staged/' });
      expect(staged.objects.some(({ key }) => key.endsWith('/.upload'))).toBe(false);
    },
  );

  it('discards an uploaded attachment when the JSON document ends incorrectly', async () => {
    const token = await seedToken('broken-streamed-publish');
    const name = `broken-streamed-${crypto.randomUUID()}`;
    const { _attachments, ...metadata } = publishDocument(name, '1.0.0');
    const text = JSON.stringify({ _attachments, ...metadata }).slice(0, -1);
    const response = await fetchWithRegistryAuthDisabled(testEnv, `/${name}`, {
      method: 'PUT',
      body: splitStream(text),
      headers: { ...registryAuthHeaders(token), 'Content-Type': 'application/json' },
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'E_PUBLISH_INVALID' });
    const staged = await testEnv.BUCKET.list({ prefix: '_staged/' });
    expect(staged.objects.some(({ key }) => key.endsWith('/.upload'))).toBe(false);
  });

  it('fails publish when R2 cannot stream the uploaded tarball for inspection', async () => {
    const token = await seedToken('broken-archive-read');
    const name = `broken-archive-read-${crypto.randomUUID()}`;
    const archive = packageArchive(name, '1.0.0');
    let failures = 0;
    const budgetedBucket = withFailingFirstUploadRead(testEnv.BUCKET, () => {
      failures += 1;
    });
    const response = await fetchWithRegistryAuthDisabled(
      { ...testEnv, BUCKET: budgetedBucket },
      `/${name}`,
      {
        method: 'PUT',
        body: JSON.stringify(withTarball(publishDocument(name, '1.0.0'), archive)),
        headers: { ...registryAuthHeaders(token), 'Content-Type': 'application/json' },
      },
    );
    expect(response.status).toBe(500);
    expect(failures).toBe(1);
    const packument = await fetchWithRegistryAuthDisabled(testEnv, `/${name}`);
    expect(packument.status).toBe(404);
    const staged = await testEnv.BUCKET.list({ prefix: '_staged/' });
    expect(staged.objects.some(({ key }) => key.endsWith('/.upload'))).toBe(false);
  });

  it('caps compressed gzip input bytes before DecompressionStream on chunked requests without Content-Length', async () => {
    const token = await seedToken('gzip-compressed-cap');
    const name = `gzip-cap-${crypto.randomUUID()}`;
    // Empty valid gzip member (20 bytes compressed -> 0 bytes decompressed).
    const emptyMember = new Uint8Array(
      await new Response(
        new Blob(['']).stream().pipeThrough(new CompressionStream('gzip')),
      ).arrayBuffer(),
    );
    // Repeat enough empty members to exceed MAX_JSON_BODY_BYTES (1024) in compressed input while
    // producing zero decompressed output bytes.
    const repeated = new Uint8Array(emptyMember.byteLength * 100);
    for (let index = 0; index < 100; index += 1) {
      repeated.set(emptyMember, index * emptyMember.byteLength);
    }

    const chunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(repeated);
        controller.close();
      },
    });
    const response = await fetchWithRegistryAuthDisabled(
      { ...testEnv, MAX_JSON_BODY_BYTES: '1024' },
      `/${name}`,
      {
        method: 'PUT',
        body: chunkedStream,
        headers: {
          ...registryAuthHeaders(token),
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
        },
      },
    );
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ code: 'E_PAYLOAD_TOO_LARGE' });
  });

  it('bounds discarded readme and unspooled tarball strings with dense escapes and 0x7F controls', async () => {
    const denseTarballJson = `{"_attachments":{"pkg-1.0.0.tgz":{"data":"${'\\\\\u007f'.repeat(800_000)}"}}}`;
    const startedUnspooled = performance.now();
    await expect(
      parsePublishJson(splitStream(denseTarballJson, 64 * 1024), {
        maxBytes: 70 * 1024 * 1024,
        maxReadmeBytes: 256 * 1024,
        spoolTarball: null,
      }),
    ).rejects.toMatchObject({ status: 413, code: 'E_PAYLOAD_TOO_LARGE' });
    expect(performance.now() - startedUnspooled).toBeLessThan(5000);

    const token = await seedToken('dense-escapes-readme');
    const name = `dense-escapes-${crypto.randomUUID()}`;
    const denseReadmePayload = `{"readme":"${'\\\\\u007f'.repeat(900_000)}"}`;
    const compressed = new Blob([denseReadmePayload])
      .stream()
      .pipeThrough(new CompressionStream('gzip'));
    const startedReadme = performance.now();
    const response = await fetchWithRegistryAuthDisabled(testEnv, `/${name}`, {
      method: 'PUT',
      body: compressed,
      headers: {
        ...registryAuthHeaders(token),
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
      },
    });
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ code: 'E_PAYLOAD_TOO_LARGE' });
    expect(performance.now() - startedReadme).toBeLessThan(5000);
  });
});

/**
 * Replaces an R2 object's readable body with a stream that errors immediately.
 */
function withFailingBody(stored: R2ObjectBody): R2ObjectBody {
  const failingStream = new ReadableStream<Uint8Array>({
    pull: (controller) => controller.error(new Error('test R2 read failure')),
  });
  return {
    key: stored.key,
    version: stored.version,
    size: stored.size,
    etag: stored.etag,
    httpEtag: stored.httpEtag,
    checksums: stored.checksums,
    uploaded: stored.uploaded,
    storageClass: stored.storageClass,
    writeHttpMetadata: (headers) => stored.writeHttpMetadata(headers),
    body: failingStream,
    bodyUsed: stored.bodyUsed,
    arrayBuffer: () => stored.arrayBuffer(),
    bytes: () => stored.bytes(),
    text: () => stored.text(),
    json: () => stored.json(),
    blob: () => stored.blob(),
  };
}

/**
 * Wraps an R2 bucket so the first read of a temporary `.upload` object fails mid-stream.
 */
function withFailingFirstUploadRead(bucket: R2Bucket, onFailure: () => void): R2Bucket {
  let failed = false;
  async function getObject(key: string): Promise<R2ObjectBody | null>;
  async function getObject(
    key: string,
    options: R2GetOptions & { onlyIf: R2Conditional | Headers },
  ): Promise<R2Object | R2ObjectBody | null>;
  async function getObject(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null>;
  async function getObject(
    key: string,
    options?: R2GetOptions,
  ): Promise<R2Object | R2ObjectBody | null> {
    const object = options === undefined ? await bucket.get(key) : await bucket.get(key, options);
    if (object === null || !('body' in object) || !key.endsWith('/.upload') || failed) {
      return object;
    }

    failed = true;
    onFailure();
    return withFailingBody(object);
  }

  return {
    head: (key) => bucket.head(key),
    get: getObject,
    put: (key, value, options) => bucket.put(key, value, options),
    createMultipartUpload: (key, options) => bucket.createMultipartUpload(key, options),
    resumeMultipartUpload: (key, uploadId) => bucket.resumeMultipartUpload(key, uploadId),
    delete: (keys) => bucket.delete(keys),
    list: (options) => bucket.list(options),
  };
}

/**
 * Mimics body arrival independent of the client's JSON token boundaries.
 */
function splitStream(text: string, chunkBytes = 11): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  return new ReadableStream({
    pull: (controller) => {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }

      controller.enqueue(bytes.subarray(offset, offset + chunkBytes));
      offset += chunkBytes;
    },
  });
}

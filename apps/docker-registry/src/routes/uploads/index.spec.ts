import { it as effectIt } from '@effect/vitest';
import { bucketForInterruptedWrites } from '@tarlane/storage/test';
import { BackgroundWork } from '@tarlane/workers';
import { Effect, Fiber, Layer, Schema } from 'effect';
import { HttpServerRequest, HttpServerResponse } from 'effect/http';
import { TestClock } from 'effect/testing';
import { beforeAll, describe, expect, it } from 'vitest';

import type { Env } from '../../env.ts';

import { dockerHttpApp, underV2 } from '../../runtime/http.ts';
import { makeDockerLayer } from '../../runtime/layer.ts';
import { runDockerCleanup } from '../../storage/cleanup/index.ts';
import { dockerBlobKey } from '../../storage/objects/keys.ts';
import {
  MAX_ACTIVE_UPLOADS_PER_CREDENTIAL,
  MAX_UPLOAD_WRITER_SECONDS,
} from '../../storage/uploads/index.ts';
import { afterD1Statement, beforeD1Statement } from '../../test/d1-spy.ts';
import {
  applyDockerTestMigrations,
  dockerBearerHeader,
  fetchDocker,
  seedDockerCredential,
  testEnv,
} from '../../test/docker-auth.ts';
import { spyOnR2 } from '../../test/r2-spy.ts';
import { runDocker } from '../../test/run.ts';
import { uploadRoute } from './index.ts';

const parseChunkEntries = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ key: Schema.String }))),
);

function putInit(headers: Record<string, string>, body: Uint8Array): RequestInit {
  const init: RequestInit = {
    method: 'PUT',
    headers: { ...headers, 'Content-Length': String(body.length) },
  };
  if (body.length > 0) {
    init.body = body;
  }

  return init;
}

function wrapBucketPut(base: R2Bucket, onPut: () => void): R2Bucket {
  function put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    options?: R2PutOptions & { onlyIf: R2Conditional | Headers },
  ): Promise<R2Object | null>;
  function put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    options?: R2PutOptions,
  ): Promise<R2Object>;
  function put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    options?: R2PutOptions,
  ): Promise<R2Object | null> {
    onPut();
    return base.put(key, value, options);
  }

  return {
    head: (key) => base.head(key),
    get: base.get.bind(base),
    put,
    createMultipartUpload: (key, options) => base.createMultipartUpload(key, options),
    resumeMultipartUpload: (key, uploadId) => base.resumeMultipartUpload(key, uploadId),
    delete: (keys) => base.delete(keys),
    list: (options) => base.list(options),
  };
}

function wrapBucketGet(base: R2Bucket, onGet: (key: string) => Promise<void>): R2Bucket {
  function get(
    key: string,
    options: R2GetOptions & { onlyIf: R2Conditional | Headers },
  ): Promise<R2ObjectBody | R2Object | null>;
  function get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null>;
  async function get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | R2Object | null> {
    await onGet(key);
    return base.get(key, options);
  }

  return {
    head: (key) => base.head(key),
    get,
    put: base.put.bind(base),
    createMultipartUpload: (key, options) => base.createMultipartUpload(key, options),
    resumeMultipartUpload: (key, uploadId) => base.resumeMultipartUpload(key, uploadId),
    delete: (keys) => base.delete(keys),
    list: (options) => base.list(options),
  };
}

describe('Docker upload routes', () => {
  beforeAll(applyDockerTestMigrations);

  it('still requires authentication for anonymous writes when public pull mode is enabled', async () => {
    const response = await fetchDocker(
      '/v2/team/public/blobs/uploads/',
      { method: 'POST' },
      { DOCKER_REQUIRE_AUTH: 'false' },
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toContain(
      'scope="repository:team/public:pull,push"',
    );
  });

  it('creates an upload, accepts chunks, verifies digest, commits the blob, and links it to the repository', async () => {
    const credential = await seedDockerCredential('upload-route-pusher', {
      scopes: [
        { action: 'pull', target: 'team/api' },
        { action: 'push', target: 'team/api' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/api:pull,push']);
    const start = await fetchDocker('/v2/team/api/blobs/uploads/', { method: 'POST', headers });
    expect(start.status).toBe(202);
    const uploadUrl = start.headers.get('Location');
    const uploadId = start.headers.get('Docker-Upload-UUID');
    expect(uploadUrl).toMatch(/^\/v2\/team\/api\/blobs\/uploads\//);
    expect(start.headers.get('OCI-Chunk-Min-Length')).toBe(String(32 * 1024 * 1024));
    expect(uploadId).toBeTruthy();

    const status = await fetchDocker(uploadUrl ?? '', { method: 'GET', headers });
    expect(status.status).toBe(204);
    expect(status.headers.get('Docker-Upload-UUID')).toBe(uploadId);
    expect(status.headers.get('Range')).toBe('0-0');
    const headStatus = await fetchDocker(uploadUrl ?? '', { method: 'HEAD', headers });
    expect(headStatus.status).toBe(204);
    expect(headStatus.headers.get('Docker-Upload-UUID')).toBe(uploadId);
    expect(await headStatus.text()).toBe('');

    const first = new TextEncoder().encode('hello ');
    const patch = await fetchDocker(uploadUrl ?? '', {
      method: 'PATCH',
      headers: {
        ...headers,
        'Content-Length': String(first.byteLength),
        'Content-Type': 'application/octet-stream',
      },
      body: first,
    });
    expect(patch.status).toBe(202);
    expect(patch.headers.get('Range')).toBe('0-5');

    const second = new TextEncoder().encode('world');
    const fullDigest = await digestForBytes(new TextEncoder().encode('hello world'));
    const commit = await fetchDocker(`${uploadUrl}?digest=${fullDigest}`, {
      method: 'PUT',
      headers: {
        ...headers,
        'Content-Length': String(second.byteLength),
        'Content-Type': 'application/octet-stream',
      },
      body: second,
    });
    expect(commit.status).toBe(201);
    expect(commit.headers.get('Docker-Content-Digest')).toBe(fullDigest);
    expect(commit.headers.get('Location')).toBe(`/v2/team/api/blobs/${fullDigest}`);
    await expect(
      testEnv.DB.prepare('SELECT r2_key FROM docker_blobs WHERE digest = ?')
        .bind(fullDigest)
        .first<{ r2_key: string }>()
        .then((row) => testEnv.BUCKET.get(row?.r2_key ?? ''))
        .then((object) => object?.text()),
    ).resolves.toBe('hello world');
    await expect(
      testEnv.DB.prepare('SELECT status, committed_blob_digest FROM docker_uploads WHERE id = ?')
        .bind(uploadId)
        .first(),
    ).resolves.toMatchObject({ status: 'committed', committed_blob_digest: fullDigest });
    await expect(
      testEnv.DB.prepare(
        'SELECT blob_digest FROM docker_repository_blobs WHERE repository_name = ? AND blob_digest = ?',
      )
        .bind('team/api', fullDigest)
        .first(),
    ).resolves.toMatchObject({ blob_digest: fullDigest });
  });

  it('rejects malformed and mismatched commit digests', async () => {
    const credential = await seedDockerCredential('upload-route-invalid-digest', {
      scopes: [
        { action: 'pull', target: 'team/bad' },
        { action: 'push', target: 'team/bad' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/bad:pull,push']);
    const start = await fetchDocker('/v2/team/bad/blobs/uploads/', { method: 'POST', headers });
    const uploadUrl = start.headers.get('Location') ?? '';
    const malformed = await fetchDocker(`${uploadUrl}?digest=sha512:bad`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Length': '4' },
      body: new TextEncoder().encode('body'),
    });
    const mismatch = await fetchDocker(`${uploadUrl}?digest=sha256:${'0'.repeat(64)}`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Length': '4' },
      body: new TextEncoder().encode('body'),
    });

    expect(malformed.status).toBe(400);
    expect(mismatch.status).toBe(400);
    await expect(mismatch.json()).resolves.toMatchObject({ errors: [{ code: 'DIGEST_INVALID' }] });
    await expect(
      testEnv.DB.prepare(
        'SELECT credential_id, upload_id, reference, status, error_code FROM docker_push_attempts WHERE repository_name = ?',
      )
        .bind('team/bad')
        .all(),
    ).resolves.toMatchObject({
      results: [
        {
          credential_id: credential.id,
          upload_id: expect.any(String),
          reference: `sha256:${'0'.repeat(64)}`,
          status: 'failed',
          error_code: 'DIGEST_INVALID',
        },
      ],
    });
  });

  it('rejects chunks that exceed the configured maximum blob size', async () => {
    const credential = await seedDockerCredential('upload-route-too-large', {
      scopes: [
        { action: 'pull', target: 'team/too-large' },
        { action: 'push', target: 'team/too-large' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/too-large:pull,push']);
    const start = await fetchDocker('/v2/team/too-large/blobs/uploads/', {
      method: 'POST',
      headers,
    });
    const uploadUrl = start.headers.get('Location') ?? '';
    const response = await fetchDocker(
      uploadUrl,
      {
        method: 'PATCH',
        headers: { ...headers, 'Content-Length': '9' },
        body: new TextEncoder().encode('too large'),
      },
      { MAX_BLOB_BYTES: '3' },
    );
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      errors: [{ code: 'BLOB_UPLOAD_INVALID' }],
    });
  });

  it('rejects stale or out-of-order upload ranges before appending bytes', async () => {
    const credential = await seedDockerCredential('upload-route-range-mismatch', {
      scopes: [
        { action: 'pull', target: 'team/range' },
        { action: 'push', target: 'team/range' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/range:pull,push']);
    const start = await fetchDocker('/v2/team/range/blobs/uploads/', { method: 'POST', headers });
    const uploadUrl = start.headers.get('Location') ?? '';
    const uploadId = start.headers.get('Docker-Upload-UUID') ?? '';

    await fetchDocker(uploadUrl, {
      method: 'PATCH',
      headers: { ...headers, 'Content-Length': '3', 'Content-Range': '0-2' },
      body: new TextEncoder().encode('abc'),
    });
    const response = await fetchDocker(uploadUrl, {
      method: 'PATCH',
      headers: { ...headers, 'Content-Length': '3', 'Content-Range': '1-3' },
      body: new TextEncoder().encode('def'),
    });
    expect(response.status).toBe(416);
    await expect(response.json()).resolves.toMatchObject({
      errors: [{ code: 'BLOB_UPLOAD_INVALID' }],
    });
    await expect(
      testEnv.DB.prepare('SELECT byte_offset FROM docker_uploads WHERE id = ?')
        .bind(uploadId)
        .first(),
    ).resolves.toMatchObject({ byte_offset: 3 });
  });

  it('returns recovery headers on 416 and validates the closing PUT range before writing', async () => {
    const credential = await seedDockerCredential('upload-route-416-recovery', {
      scopes: [
        { action: 'pull', target: 'team/recover' },
        { action: 'push', target: 'team/recover' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/recover:pull,push']);
    const start = await fetchDocker('/v2/team/recover/blobs/uploads/', { method: 'POST', headers });
    const uploadUrl = start.headers.get('Location') ?? '';
    const uploadId = start.headers.get('Docker-Upload-UUID') ?? '';
    const digest = await sha256Digest('abcdef');
    await fetchDocker(uploadUrl, {
      method: 'PATCH',
      headers: { ...headers, 'Content-Length': '3', 'Content-Range': '0-2' },
      body: new TextEncoder().encode('abc'),
    });

    const overlap = await fetchDocker(uploadUrl, {
      method: 'PATCH',
      headers: { ...headers, 'Content-Length': '3', 'Content-Range': '0-2' },
      body: new TextEncoder().encode('abc'),
    });
    const badPut = await fetchDocker(`${uploadUrl}?digest=${digest}`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Length': '3', 'Content-Range': '0-2' },
      body: new TextEncoder().encode('def'),
    });
    const goodPut = await fetchDocker(`${uploadUrl}?digest=${digest}`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Length': '3', 'Content-Range': '3-5' },
      body: new TextEncoder().encode('def'),
    });

    expect(overlap.status).toBe(416);
    expect(overlap.headers.get('Docker-Upload-UUID')).toBe(uploadId);
    expect(overlap.headers.get('Location')).toBe(uploadUrl);
    expect(overlap.headers.get('Range')).toBe('0-2');
    expect(badPut.status).toBe(416);
    expect(badPut.headers.get('Range')).toBe('0-2');
    expect(goodPut.status).toBe(201);
  });

  it('cancels the session and deletes chunks after a digest mismatch', async () => {
    const credential = await seedDockerCredential('upload-route-mismatch-cancel', {
      scopes: [
        { action: 'pull', target: 'team/mismatch' },
        { action: 'push', target: 'team/mismatch' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/mismatch:pull,push']);
    const start = await fetchDocker('/v2/team/mismatch/blobs/uploads/', {
      method: 'POST',
      headers,
    });
    const uploadUrl = start.headers.get('Location') ?? '';
    const uploadId = start.headers.get('Docker-Upload-UUID') ?? '';
    await fetchDocker(uploadUrl, {
      method: 'PATCH',
      headers: { ...headers, 'Content-Length': '3' },
      body: new TextEncoder().encode('abc'),
    });

    const put = await fetchDocker(`${uploadUrl}?digest=sha256:${'0'.repeat(64)}`, {
      method: 'PUT',
      headers,
    });
    const status = await fetchDocker(uploadUrl, { headers });

    expect(put.status).toBe(400);
    expect(status.status).toBe(404);
    const leftovers = await testEnv.BUCKET.list({
      prefix: `docker/uploads/${uploadId}`,
    });
    expect(leftovers.objects).toEqual([]);
    await expect(
      testEnv.DB.prepare(
        "SELECT COUNT(*) AS count FROM docker_push_attempts WHERE upload_id = ? AND status = 'failed'",
      )
        .bind(uploadId)
        .first(),
    ).resolves.toEqual({ count: 1 });
  });

  it('rejects final chunks that exceed the cumulative maximum blob size', async () => {
    const credential = await seedDockerCredential('upload-route-final-too-large', {
      scopes: [
        { action: 'pull', target: 'team/final-too-large' },
        { action: 'push', target: 'team/final-too-large' },
      ],
    });
    const headers = await dockerBearerHeader(credential, [
      'repository:team/final-too-large:pull,push',
    ]);
    const start = await fetchDocker('/v2/team/final-too-large/blobs/uploads/', {
      method: 'POST',
      headers,
    });
    const uploadUrl = start.headers.get('Location') ?? '';
    await fetchDocker(
      uploadUrl,
      {
        method: 'PATCH',
        headers: { ...headers, 'Content-Length': '3' },
        body: new TextEncoder().encode('abc'),
      },
      { MAX_BLOB_BYTES: '5' },
    );

    const digest = await digestForBytes(new TextEncoder().encode('abcdef'));
    const response = await fetchDocker(
      `${uploadUrl}?digest=${digest}`,
      {
        method: 'PUT',
        headers: { ...headers, 'Content-Length': '3' },
        body: new TextEncoder().encode('def'),
      },
      { MAX_BLOB_BYTES: '5' },
    );
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      errors: [{ code: 'BLOB_UPLOAD_INVALID' }],
    });
  });

  it('mounts blobs from another repository when the bearer token can pull the source', async () => {
    const digest = await seedRepositoryBlob('team/source', 'mountable layer');
    const credential = await seedDockerCredential('upload-route-mount', {
      scopes: [
        { action: 'pull', target: 'team/source' },
        { action: 'pull', target: 'team/dest' },
        { action: 'push', target: 'team/dest' },
      ],
    });
    const headers = await dockerBearerHeader(credential, [
      'repository:team/source:pull',
      'repository:team/dest:pull,push',
    ]);
    const response = await fetchDocker(
      `/v2/team/dest/blobs/uploads/?mount=${digest}&from=team/source`,
      {
        method: 'POST',
        headers,
      },
    );
    expect(response.status).toBe(201);
    expect(response.headers.get('Docker-Content-Digest')).toBe(digest);
    expect(response.headers.get('Location')).toBe(`/v2/team/dest/blobs/${digest}`);
    await expect(
      testEnv.DB.prepare(
        'SELECT blob_digest FROM docker_repository_blobs WHERE repository_name = ? AND blob_digest = ?',
      )
        .bind('team/dest', digest)
        .first(),
    ).resolves.toMatchObject({ blob_digest: digest });
  });

  it('renews an existing link on mount so cleanup keeps it until the manifest push', async () => {
    const digest = await seedRepositoryBlob('team/source', 'remounted layer');
    const untouched = await seedRepositoryBlob('team/remount', 'stale layer');
    await seedRepositoryBlob('team/remount', 'remounted layer');
    await testEnv.DB.prepare(
      "UPDATE docker_repository_blobs SET created_at = 1 WHERE repository_name = 'team/remount'",
    ).run();
    const credential = await seedDockerCredential('upload-route-remount', {
      scopes: [
        { action: 'pull', target: 'team/source' },
        { action: 'pull', target: 'team/remount' },
        { action: 'push', target: 'team/remount' },
      ],
    });
    const headers = await dockerBearerHeader(credential, [
      'repository:team/source:pull',
      'repository:team/remount:pull,push',
    ]);
    const response = await fetchDocker(
      `/v2/team/remount/blobs/uploads/?mount=${digest}&from=team/source`,
      { method: 'POST', headers },
    );
    expect(response.status).toBe(201);

    await runDocker({ ...testEnv, DOCKER_ENABLE_DELETE: 'true' }, runDockerCleanup());
    const links = await testEnv.DB.prepare(
      "SELECT blob_digest FROM docker_repository_blobs WHERE repository_name = 'team/remount'",
    ).all<{ blob_digest: string }>();
    // The link nobody renewed is collected, so the cleanup did run over this repository.
    expect(links.results).not.toContainEqual({ blob_digest: untouched });
    expect(links.results).toContainEqual({ blob_digest: digest });
  });

  it('cancels uploads and removes temporary objects', async () => {
    const credential = await seedDockerCredential('upload-route-cancel', {
      scopes: [
        { action: 'pull', target: 'team/cancel' },
        { action: 'push', target: 'team/cancel' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/cancel:pull,push']);
    const start = await fetchDocker('/v2/team/cancel/blobs/uploads/', { method: 'POST', headers });
    const uploadUrl = start.headers.get('Location') ?? '';
    const uploadId = start.headers.get('Docker-Upload-UUID') ?? '';

    await fetchDocker(uploadUrl, {
      method: 'PATCH',
      headers: { ...headers, 'Content-Length': '9' },
      body: new TextEncoder().encode('temporary'),
    });
    const cancelled = await fetchDocker(uploadUrl, { method: 'DELETE', headers });
    expect(cancelled.status).toBe(204);
    await expect(
      testEnv.DB.prepare('SELECT status FROM docker_uploads WHERE id = ?').bind(uploadId).first(),
    ).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('keeps an existing blob intact when another upload claims its digest with different bytes', async () => {
    const digest = await seedRepositoryBlob('team/victim', 'legitimate layer');
    const credential = await seedDockerCredential('upload-route-overwrite', {
      scopes: [
        { action: 'pull', target: 'team/attacker' },
        { action: 'push', target: 'team/attacker' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/attacker:pull,push']);
    const start = await fetchDocker('/v2/team/attacker/blobs/uploads/', {
      method: 'POST',
      headers,
    });
    const uploadUrl = start.headers.get('Location') ?? '';
    const commit = await fetchDocker(`${uploadUrl}?digest=${digest}`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Length': '7' },
      body: new TextEncoder().encode('garbage'),
    });
    expect(commit.status).toBe(400);
    await expect(
      testEnv.BUCKET.get(dockerBlobKey(digest, 'seed')).then((object) => object?.text()),
    ).resolves.toBe('legitimate layer');
    await expect(
      testEnv.DB.prepare(
        'SELECT blob_digest FROM docker_repository_blobs WHERE repository_name = ?',
      )
        .bind('team/attacker')
        .first(),
    ).resolves.toBeNull();
  });

  it('links an already stored blob after verifying re-uploaded bytes without rewriting it', async () => {
    const digest = await seedRepositoryBlob('team/source', 'shared layer');
    const credential = await seedDockerCredential('upload-route-relink', {
      scopes: [
        { action: 'pull', target: 'team/relink' },
        { action: 'push', target: 'team/relink' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/relink:pull,push']);
    const start = await fetchDocker('/v2/team/relink/blobs/uploads/', { method: 'POST', headers });
    const uploadUrl = start.headers.get('Location') ?? '';
    const commit = await fetchDocker(`${uploadUrl}?digest=${digest}`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Length': '12' },
      body: new TextEncoder().encode('shared layer'),
    });
    expect(commit.status).toBe(201);
    await expect(
      testEnv.DB.prepare('SELECT r2_key FROM docker_blobs WHERE digest = ?').bind(digest).first(),
    ).resolves.toMatchObject({ r2_key: dockerBlobKey(digest, 'seed') });
    await expect(
      testEnv.DB.prepare(
        'SELECT blob_digest FROM docker_repository_blobs WHERE repository_name = ?',
      )
        .bind('team/relink')
        .first(),
    ).resolves.toMatchObject({ blob_digest: digest });
  });

  it('streams PATCH bodies without a Content-Length into chunk objects', async () => {
    const credential = await seedDockerCredential('upload-route-streamed', {
      scopes: [
        { action: 'pull', target: 'team/streamed' },
        { action: 'push', target: 'team/streamed' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/streamed:pull,push']);
    const start = await fetchDocker('/v2/team/streamed/blobs/uploads/', {
      method: 'POST',
      headers,
    });
    const uploadUrl = start.headers.get('Location') ?? '';
    const parts = ['streamed ', 'layer ', 'bytes'].map((part) => new TextEncoder().encode(part));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) {
          controller.enqueue(part);
        }

        controller.close();
      },
    });
    const patch = await fetchDocker(uploadUrl, { method: 'PATCH', headers, body });
    expect(patch.status).toBe(202);
    expect(patch.headers.get('Range')).toBe('0-19');

    const digest = await digestForBytes(new TextEncoder().encode('streamed layer bytes'));
    const commit = await fetchDocker(`${uploadUrl}?digest=${digest}`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Length': '0' },
    });
    expect(commit.status).toBe(201);
  });

  it('rejects streamed PATCH bodies that exceed the configured maximum blob size', async () => {
    const credential = await seedDockerCredential('upload-route-streamed-large', {
      scopes: [
        { action: 'pull', target: 'team/streamed-large' },
        { action: 'push', target: 'team/streamed-large' },
      ],
    });
    const headers = await dockerBearerHeader(credential, [
      'repository:team/streamed-large:pull,push',
    ]);
    const start = await fetchDocker('/v2/team/streamed-large/blobs/uploads/', {
      method: 'POST',
      headers,
    });
    const uploadUrl = start.headers.get('Location') ?? '';
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('too large'));
        controller.close();
      },
    });
    const response = await fetchDocker(
      uploadUrl,
      { method: 'PATCH', headers, body },
      { MAX_BLOB_BYTES: '3' },
    );
    expect(response.status).toBe(413);
  });

  it('accepts a single-request monolithic upload with a digest query parameter', async () => {
    const credential = await seedDockerCredential('upload-route-monolithic', {
      scopes: [
        { action: 'pull', target: 'team/mono' },
        { action: 'push', target: 'team/mono' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/mono:pull,push']);
    const bytes = new TextEncoder().encode('monolithic');
    const digest = await digestForBytes(bytes);
    const response = await fetchDocker(`/v2/team/mono/blobs/uploads/?digest=${digest}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Length': String(bytes.byteLength) },
      body: bytes,
    });
    expect(response.status).toBe(201);
    expect(response.headers.get('Docker-Content-Digest')).toBe(digest);
    const blob = await fetchDocker(`/v2/team/mono/blobs/${digest}`, { headers });
    expect(new TextDecoder().decode(await blob.arrayBuffer())).toBe('monolithic');
  });

  it('leaves no active session behind when a single-request upload fails', async () => {
    const repository = 'team/mono-failed';
    const credential = await seedDockerCredential('upload-route-mono-failed', {
      scopes: [
        { action: 'pull', target: repository },
        { action: 'push', target: repository },
      ],
    });
    const headers = await dockerBearerHeader(credential, [`repository:${repository}:pull,push`]);
    const digest = await sha256Digest('expected');
    const post = (query: string, body: BodyInit, env: Partial<Env> = {}) =>
      fetchDocker(
        `/v2/${repository}/blobs/uploads/?digest=${query}`,
        { method: 'POST', headers, body, duplex: 'half' } as RequestInit,
        env,
      );
    const sessions = async () => {
      const { results } = await testEnv.DB.prepare(
        'SELECT id, status FROM docker_uploads WHERE credential_id = ? ORDER BY rowid',
      )
        .bind(credential.id)
        .all<{ id: string; status: string }>();
      return results;
    };

    // A digest that can never match is refused before a session exists.
    await Promise.all(
      ['not-a-digest', 'sha256:abc', ''].map(async (malformed) => {
        const response = await post(malformed, 'expected');
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
          errors: [{ code: 'DIGEST_INVALID' }],
        });
      }),
    );
    await expect(sessions()).resolves.toEqual([]);

    const streamed = await post(digest, new Blob(['expected']).stream(), { MAX_BLOB_BYTES: '3' });
    expect(streamed.status).toBe(413);
    const mismatched = await post(digest, 'something else');
    expect(mismatched.status).toBe(400);

    const ended = await sessions();
    expect(ended).toHaveLength(2);
    await Promise.all(
      ended.map(async (session) => {
        expect(['cancelled', 'failed']).toContain(session.status);
        await expect(chunkObjects(session.id)).resolves.toEqual([]);
      }),
    );

    // The same credential can still complete the upload.
    expect((await post(digest, 'expected')).status).toBe(201);
    expect((await sessions()).at(-1)?.status).toBe('committed');
  });

  it('answers a retryable 503 to a blob commit whose object cleanup retired first', async () => {
    const credential = await seedDockerCredential('upload-route-retired', {
      scopes: [
        { action: 'pull', target: 'team/retired-blob' },
        { action: 'push', target: 'team/retired-blob' },
      ],
    });
    const headers = await dockerBearerHeader(credential, [
      'repository:team/retired-blob:pull,push',
    ]);
    const bytes = new TextEncoder().encode('retired before publication');
    const digest = await digestForBytes(bytes);
    // The scheduled cleanup claims every commit attempt's object (the commit
    // and its one server-side retry) before the attempt can record it.
    const racing = afterD1Statement(
      testEnv,
      (query) => query.includes('INSERT INTO docker_object_deletions (object_key, created_at)'),
      async () => {
        await testEnv.DB.prepare(
          'UPDATE docker_object_deletions SET claimed_at = 1 WHERE substr(object_key, 1, ?) = ? AND upload_id IS NULL',
        )
          .bind(dockerBlobKey(digest, '').length, dockerBlobKey(digest, ''))
          .run();
      },
    );
    const push = (overrides: Partial<Env>) =>
      fetchDocker(
        `/v2/team/retired-blob/blobs/uploads/?digest=${digest}`,
        {
          method: 'POST',
          headers: { ...headers, 'Content-Length': String(bytes.byteLength) },
          body: bytes,
        },
        overrides,
      );
    const refused = await push({ DB: racing.DB });
    expect(refused.status).toBe(503);
    expect(refused.headers.get('Retry-After')).toBe('1');
    await expect(refused.json()).resolves.toMatchObject({ errors: [{ code: 'UNAVAILABLE' }] });
    await expect(push({}).then((response) => response.status)).resolves.toBe(201);
  });

  for (const retry of ['body', 'range', 'empty'] as const) {
    it(`retries the same final PUT after a 503 without appending again (${retry})`, async () => {
      const repository = `team/commit-retry-${retry}`;
      const credential = await seedDockerCredential(`commit-retry-${retry}`, {
        scopes: [
          { action: 'pull', target: repository },
          { action: 'push', target: repository },
        ],
      });
      const headers = await dockerBearerHeader(credential, [`repository:${repository}:pull,push`]);
      const bytes = new TextEncoder().encode(`final chunk ${retry}`);
      const digest = await digestForBytes(bytes);
      const start = await fetchDocker(`/v2/${repository}/blobs/uploads/`, {
        method: 'POST',
        headers,
      });
      const location = start.headers.get('Location') ?? '';
      const url = `${location}?digest=${digest}`;
      const range = retry === 'range' ? { 'Content-Range': `0-${bytes.length - 1}` } : {};
      const put = (body: Uint8Array, overrides: Partial<Env> = {}) =>
        fetchDocker(url, putInit({ ...headers, ...range }, body), overrides);
      const racing = afterD1Statement(
        testEnv,
        (query) => query.includes('INSERT INTO docker_object_deletions (object_key, created_at)'),
        async () => {
          await testEnv.DB.prepare(
            'UPDATE docker_object_deletions SET claimed_at = 1 WHERE substr(object_key, 1, ?) = ? AND upload_id IS NULL',
          )
            .bind(dockerBlobKey(digest, '').length, dockerBlobKey(digest, ''))
            .run();
        },
      );
      expect((await put(bytes, { DB: racing.DB })).status).toBe(503);

      const response = await put(retry === 'empty' ? new Uint8Array() : bytes);
      expect(response.status).toBe(201);
      expect(response.headers.get('Docker-Content-Digest')).toBe(digest);
      // The original PUT is idempotent even after its successful publication.
      const repeated = await put(bytes);
      expect(repeated.status).toBe(201);
      expect(repeated.headers.get('Docker-Content-Digest')).toBe(digest);
      const blob = await fetchDocker(`/v2/${repository}/blobs/${digest}`, { headers });
      expect(blob.status).toBe(200);
      expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
      await expect(
        testEnv.DB.prepare('SELECT status, byte_offset FROM docker_uploads WHERE id = ?')
          .bind(location.split('/').at(-1))
          .first(),
      ).resolves.toEqual({ status: 'committed', byte_offset: bytes.length });
    });
  }

  it('refuses a wrong-length retry after a 503 and still commits the matching retry', async () => {
    const repository = 'team/commit-retry-wrong-length';
    const credential = await seedDockerCredential('commit-retry-wrong-length', {
      scopes: [
        { action: 'pull', target: repository },
        { action: 'push', target: repository },
      ],
    });
    const headers = await dockerBearerHeader(credential, [`repository:${repository}:pull,push`]);
    const bytes = new TextEncoder().encode('final chunk wrong-length');
    const digest = await digestForBytes(bytes);
    const start = await fetchDocker(`/v2/${repository}/blobs/uploads/`, {
      method: 'POST',
      headers,
    });
    const location = start.headers.get('Location') ?? '';
    const url = `${location}?digest=${digest}`;
    const put = (body: Uint8Array, overrides: Partial<Env> = {}) =>
      fetchDocker(url, putInit(headers, body), overrides);
    const racing = afterD1Statement(
      testEnv,
      (query) => query.includes('INSERT INTO docker_object_deletions (object_key, created_at)'),
      async () => {
        await testEnv.DB.prepare(
          'UPDATE docker_object_deletions SET claimed_at = 1 WHERE substr(object_key, 1, ?) = ? AND upload_id IS NULL',
        )
          .bind(dockerBlobKey(digest, '').length, dockerBlobKey(digest, ''))
          .run();
      },
    );
    expect((await put(bytes, { DB: racing.DB })).status).toBe(503);

    const refused = await put(bytes.slice(1));
    expect(refused.status).toBe(416);
    await expect(refused.json()).resolves.toMatchObject({
      errors: [{ code: 'BLOB_UPLOAD_INVALID' }],
    });
    await expect(
      testEnv.DB.prepare('SELECT status, byte_offset FROM docker_uploads WHERE id = ?')
        .bind(location.split('/').at(-1))
        .first(),
    ).resolves.toEqual({ status: 'receiving', byte_offset: bytes.length });

    const response = await put(bytes);
    expect(response.status).toBe(201);
    expect(response.headers.get('Docker-Content-Digest')).toBe(digest);
    const repeated = await put(bytes);
    expect(repeated.status).toBe(201);
    expect(repeated.headers.get('Docker-Content-Digest')).toBe(digest);
    const blob = await fetchDocker(`/v2/${repository}/blobs/${digest}`, { headers });
    expect(blob.status).toBe(200);
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
    await expect(
      testEnv.DB.prepare('SELECT status, byte_offset FROM docker_uploads WHERE id = ?')
        .bind(location.split('/').at(-1))
        .first(),
    ).resolves.toEqual({ status: 'committed', byte_offset: bytes.length });
  });

  it('rejects unsupported digest algorithms and accepts sha512 uploads', async () => {
    const credential = await seedDockerCredential('upload-algorithm-pusher', {
      scopes: [
        { action: 'pull', target: 'team/algo' },
        { action: 'push', target: 'team/algo' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/algo:pull,push']);
    const sha384 = await fetchDocker('/v2/team/algo/blobs/uploads/?digest-algorithm=sha384', {
      method: 'POST',
      headers,
    });
    const start = await fetchDocker('/v2/team/algo/blobs/uploads/?digest-algorithm=sha512', {
      method: 'POST',
      headers,
    });
    const bytes = new TextEncoder().encode('sha512 layer');
    const hash = await crypto.subtle.digest('SHA-512', bytes);
    const digest = `sha512:${[...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
    const commit = await fetchDocker(`${start.headers.get('Location')}?digest=${digest}`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Length': String(bytes.byteLength) },
      body: bytes,
    });
    const blob = await fetchDocker(`/v2/team/algo/blobs/${digest}`, { headers });

    expect(sha384.status).toBe(400);
    await expect(sha384.json()).resolves.toMatchObject({ errors: [{ code: 'DIGEST_INVALID' }] });
    expect(start.status).toBe(202);
    expect(commit.status).toBe(201);
    expect(commit.headers.get('Docker-Content-Digest')).toBe(digest);
    expect(blob.headers.get('Docker-Content-Digest')).toBe(digest);
    expect(new TextDecoder().decode(await blob.arrayBuffer())).toBe('sha512 layer');
  });
});

async function seedRepositoryBlob(repository: string, value: string): Promise<string> {
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
  )
    .bind(repository, repository)
    .run();
  const bytes = new TextEncoder().encode(value);
  const digest = await digestForBytes(bytes);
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

async function digestForBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  return `sha256:${hex}`;
}

async function sha256Digest(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return `sha256:${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

async function startUpload(name: string) {
  const credential = await seedDockerCredential(`upload-${name}`, {
    scopes: [
      { action: 'pull', target: `team/${name}` },
      { action: 'push', target: `team/${name}` },
    ],
  });
  const headers = await dockerBearerHeader(credential, [`repository:team/${name}:pull,push`]);
  const start = await fetchDocker(`/v2/team/${name}/blobs/uploads/`, { method: 'POST', headers });
  return {
    headers,
    url: start.headers.get('Location') ?? '',
    id: start.headers.get('Docker-Upload-UUID') ?? '',
  };
}

/**
 * Wraps D1 so the first statement containing `marker` runs `hook` right before it executes (on its
 * own or inside a batch): another request that slips in between this request's read of the session
 * and its conditional write.
 */
function beforeStatement(marker: string, hook: () => Promise<void>): D1Database {
  return beforeD1Statement(testEnv, (sql) => sql.includes(marker), hook).DB;
}

/**
 * Keys of every object stored under an upload session's chunk prefix.
 */
async function chunkObjects(id: string): Promise<Array<string>> {
  const row = await testEnv.DB.prepare('SELECT r2_key FROM docker_uploads WHERE id = ?')
    .bind(id)
    .first<{ r2_key: string }>();
  const listed = await testEnv.BUCKET.list({ prefix: `${row?.r2_key}.chunks/` });
  return listed.objects.map((object) => object.key);
}

/**
 * Starts an upload of `content` whose first final PUT answered 503 (cleanup claimed both commit
 * attempts' objects), so the session is frozen with the digest.
 */
async function frozenUpload(name: string, content = `frozen ${name}`) {
  const repository = `team/frozen-${name}`;
  const credential = await seedDockerCredential(`frozen-${name}`, {
    scopes: [
      { action: 'pull', target: repository },
      { action: 'push', target: repository },
      { action: 'delete', target: repository },
    ],
  });
  const headers = await dockerBearerHeader(credential, [
    `repository:${repository}:pull,push,delete`,
  ]);
  const bytes = new TextEncoder().encode(content);
  const digest = await digestForBytes(bytes);
  const start = await fetchDocker(`/v2/${repository}/blobs/uploads/`, {
    method: 'POST',
    headers,
  });
  const location = start.headers.get('Location') ?? '';
  const id = location.split('/').at(-1) ?? '';
  const put = (body: Uint8Array, overrides: Partial<Env> = {}, putDigest = digest) =>
    fetchDocker(`${location}?digest=${putDigest}`, putInit(headers, body), overrides);
  const session = () =>
    testEnv.DB.prepare(
      'SELECT status, byte_offset, expected_digest, commit_final_size FROM docker_uploads WHERE id = ?',
    )
      .bind(id)
      .first();
  const retired = afterD1Statement(
    testEnv,
    (query) => query.includes('INSERT INTO docker_object_deletions (object_key, created_at)'),
    async () => {
      await testEnv.DB.prepare(
        'UPDATE docker_object_deletions SET claimed_at = 1 WHERE substr(object_key, 1, ?) = ? AND upload_id IS NULL',
      )
        .bind(dockerBlobKey(digest, '').length, dockerBlobKey(digest, ''))
        .run();
    },
  );
  expect((await put(bytes, { DB: retired.DB })).status).toBe(503);
  return { repository, headers, bytes, digest, location, put, session };
}

/**
 * Commits `upload` with another retry and then deletes the blob from its repository.
 */
async function commitAndDelete(upload: Awaited<ReturnType<typeof frozenUpload>>) {
  const inner = await upload.put(upload.bytes);
  expect(inner.status).toBe(201);
  const deleted = await fetchDocker(
    `/v2/${upload.repository}/blobs/${upload.digest}`,
    { method: 'DELETE', headers: upload.headers },
    { DOCKER_ENABLE_DELETE: 'true' },
  );
  expect(deleted.status).toBe(202);
}

describe('Docker upload routes under concurrency and bad lengths', () => {
  beforeAll(applyDockerTestMigrations);

  it('answers a body that does not match its Content-Range with 400 and keeps the offset', async () => {
    const upload = await startUpload('range-length');
    const short = await fetchDocker(upload.url, {
      method: 'PATCH',
      headers: { ...upload.headers, 'Content-Range': '0-9', 'Transfer-Encoding': 'chunked' },
      body: new Blob(['abc']).stream(),
      duplex: 'half',
    } as RequestInit);
    expect(short.status).toBe(400);
    await expect(short.json()).resolves.toMatchObject({
      errors: [{ code: 'BLOB_UPLOAD_INVALID' }],
    });
    await expect(
      testEnv.DB.prepare('SELECT byte_offset FROM docker_uploads WHERE id = ?')
        .bind(upload.id)
        .first(),
    ).resolves.toEqual({ byte_offset: 0 });
    const status = await fetchDocker(upload.url, { method: 'GET', headers: upload.headers });
    expect(status.headers.get('Range')).toBe('0-0');
  });

  it('answers 416 with the current offset to a PATCH that lost the race, and 404 after a cancel', async () => {
    const upload = await startUpload('lost-race');
    const patch = (body: string, range: string) =>
      fetchDocker(upload.url, {
        method: 'PATCH',
        headers: {
          ...upload.headers,
          'Content-Length': String(body.length),
          'Content-Range': range,
        },
        body,
      });
    expect((await patch('first', '0-4')).status).toBe(202);
    // Same offset again: out of order, the client resumes from the reported range.
    const stale = await patch('other', '0-4');
    expect(stale.status).toBe(416);
    expect(stale.headers.get('Range')).toBe('0-4');
    expect((await patch('next!', '5-9')).status).toBe(202);

    const cancel = await fetchDocker(upload.url, { method: 'DELETE', headers: upload.headers });
    expect(cancel.status).toBe(204);
    expect((await patch('late!', '10-14')).status).toBe(404);
    await expect(
      testEnv.DB.prepare('SELECT status FROM docker_uploads WHERE id = ?').bind(upload.id).first(),
    ).resolves.toEqual({ status: 'cancelled' });
  });

  it('answers 416 with the winner range to a PATCH whose conditional write loses a real race', async () => {
    const upload = await startUpload('real-race');
    const patch = (body: string, range: string, env: Partial<Env> = {}) =>
      fetchDocker(
        upload.url,
        {
          method: 'PATCH',
          headers: {
            ...upload.headers,
            'Content-Length': String(body.length),
            'Content-Range': range,
          },
          body,
        },
        env,
      );
    expect((await patch('first', '0-4')).status).toBe(202);
    // Both requests read offset 5; the other one publishes first.
    const racing = beforeStatement("SET status = 'receiving'", async () => {
      expect((await patch('other', '5-9')).status).toBe(202);
    });
    const lost = await patch('loser', '5-9', { DB: racing });
    expect(lost.status).toBe(416);
    await expect(lost.json()).resolves.toMatchObject({ errors: [{ code: 'BLOB_UPLOAD_INVALID' }] });
    expect(lost.headers.get('Range')).toBe('0-9');
    expect(lost.headers.get('Location')).toBe(upload.url);
    expect(lost.headers.get('Docker-Upload-UUID')).toBe(upload.id);
    // Only the winner's chunks are left, the loser removed its own.
    const row = await testEnv.DB.prepare(
      'SELECT byte_offset, r2_chunks_json FROM docker_uploads WHERE id = ?',
    )
      .bind(upload.id)
      .first<{ byte_offset: number; r2_chunks_json: string }>();
    expect(row?.byte_offset).toBe(10);
    const recorded = parseChunkEntries(row?.r2_chunks_json ?? '[]').map((chunk) => chunk.key);
    await expect(chunkObjects(upload.id)).resolves.toEqual(recorded.toSorted());
  });

  it('answers 404 to a PATCH whose session is cancelled before its conditional write', async () => {
    const upload = await startUpload('race-cancel');
    const racing = beforeStatement("SET status = 'receiving'", async () => {
      expect(
        (await fetchDocker(upload.url, { method: 'DELETE', headers: upload.headers })).status,
      ).toBe(204);
    });
    const late = await fetchDocker(
      upload.url,
      {
        method: 'PATCH',
        headers: { ...upload.headers, 'Content-Length': '4', 'Content-Range': '0-3' },
        body: 'late',
      },
      { DB: racing },
    );
    expect(late.status).toBe(404);
    await expect(late.json()).resolves.toMatchObject({ errors: [{ code: 'BLOB_UPLOAD_UNKNOWN' }] });
    await expect(chunkObjects(upload.id)).resolves.toEqual([]);
  });

  it('refuses a commit over an offset a concurrent PATCH moved, and leaks no chunk', async () => {
    const upload = await startUpload('commit-race');
    const patch = (body: string, range: string) =>
      fetchDocker(upload.url, {
        method: 'PATCH',
        headers: {
          ...upload.headers,
          'Content-Length': String(body.length),
          'Content-Range': range,
        },
        body,
      });
    expect((await patch('hello ', '0-5')).status).toBe(202);
    const digest = await sha256Digest('hello ');
    // A PATCH lands after the commit read the session and before it ends it.
    const racing = beforeStatement('SET expected_digest = ?', async () => {
      expect((await patch('world', '6-10')).status).toBe(202);
    });
    const commit = await fetchDocker(
      `${upload.url}?digest=${digest}`,
      { method: 'PUT', headers: { ...upload.headers, 'Content-Length': '0' } },
      { DB: racing },
    );
    expect(commit.status).toBe(416);
    expect(commit.headers.get('Range')).toBe('0-10');
    expect(commit.headers.get('Docker-Upload-UUID')).toBe(upload.id);
    await expect(
      testEnv.DB.prepare('SELECT status, byte_offset FROM docker_uploads WHERE id = ?')
        .bind(upload.id)
        .first(),
    ).resolves.toEqual({ status: 'receiving', byte_offset: 11 });
    await expect(chunkObjects(upload.id)).resolves.toHaveLength(2);
    // The session is still usable; cancelling it removes both chunks.
    expect(
      (await fetchDocker(upload.url, { method: 'DELETE', headers: upload.headers })).status,
    ).toBe(204);
    await expect(chunkObjects(upload.id)).resolves.toEqual([]);
  });

  it('deletes a chunk a PATCH published after the cancel read the session', async () => {
    const upload = await startUpload('cancel-race');
    const patch = (body: string, range: string) =>
      fetchDocker(upload.url, {
        method: 'PATCH',
        headers: {
          ...upload.headers,
          'Content-Length': String(body.length),
          'Content-Range': range,
        },
        body,
      });
    expect((await patch('first', '0-4')).status).toBe(202);
    const racing = beforeStatement("SET status = 'cancelled'", async () => {
      expect((await patch('second', '5-10')).status).toBe(202);
    });
    const cancel = await fetchDocker(
      upload.url,
      { method: 'DELETE', headers: upload.headers },
      { DB: racing },
    );
    expect(cancel.status).toBe(204);
    await expect(chunkObjects(upload.id)).resolves.toEqual([]);
    await expect(
      testEnv.DB.prepare('SELECT status, cleanup_pending FROM docker_uploads WHERE id = ?')
        .bind(upload.id)
        .first(),
    ).resolves.toEqual({ status: 'cancelled', cleanup_pending: 0 });
  });

  it('answers 404 to a cancel that another request ended first', async () => {
    const upload = await startUpload('cancel-twice');
    const racing = beforeStatement("SET status = 'cancelled'", async () => {
      expect(
        (await fetchDocker(upload.url, { method: 'DELETE', headers: upload.headers })).status,
      ).toBe(204);
    });
    const second = await fetchDocker(
      upload.url,
      { method: 'DELETE', headers: upload.headers },
      { DB: racing },
    );
    expect(second.status).toBe(404);
    await expect(second.json()).resolves.toMatchObject({
      errors: [{ code: 'BLOB_UPLOAD_UNKNOWN' }],
    });
  });

  effectIt.effect(
    'answers 400 to a Content-Length PATCH whose body stalls past the writer deadline',
    () =>
      Effect.gen(function* () {
        const upload = yield* Effect.promise(() => startUpload('stalled-known-length'));
        let cancelled = false;
        let reads = 0;
        let notifyStalled: (() => void) | undefined;
        const stalled = new Promise<void>((resolve) => {
          notifyStalled = resolve;
        });
        // Sends 1 MiB of a declared 2 MiB, then never sends another byte.
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            reads += 1;
            if (reads === 1) {
              controller.enqueue(new Uint8Array(1024 * 1024));
              return Promise.resolve();
            }

            notifyStalled?.();
            return new Promise<void>(() => {});
          },
          cancel() {
            cancelled = true;
          },
        });
        let notifyPut: (() => void) | undefined;
        const putStarted = new Promise<void>((resolve) => {
          notifyPut = resolve;
        });
        const bucket = wrapBucketPut(bucketForInterruptedWrites(testEnv.BUCKET), () =>
          notifyPut?.(),
        );
        const request = new Request(`http://localhost${upload.url}`, {
          method: 'PATCH',
          headers: {
            ...upload.headers,
            'Content-Length': String(2 * 1024 * 1024),
            'Content-Range': '0-2097151',
          },
          body,
          duplex: 'half',
        } as RequestInit);
        // Run the interruptible route on the test clock.
        const served = yield* dockerHttpApp([underV2(uploadRoute)]).pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(request),
          ),
          Effect.provideService(BackgroundWork, BackgroundWork.fromExecutionContext(undefined)),
          Effect.provide(Layer.fresh(makeDockerLayer({ ...routeEnv, BUCKET: bucket }))),
          Effect.interruptible,
          Effect.forkChild,
        );
        yield* Effect.promise(() => putStarted);
        yield* Effect.promise(() => stalled);
        yield* Effect.yieldNow;
        yield* TestClock.adjust(`${MAX_UPLOAD_WRITER_SECONDS} seconds`);

        const result = yield* Fiber.join(served);
        expect(result.status).toBe(400);
        expect(result.headers['content-type']).toContain('application/json');
        const response = HttpServerResponse.toWeb(result);
        expect(response.status).toBe(400);
        yield* Effect.promise(() =>
          expect(response.json()).resolves.toMatchObject({
            errors: [
              {
                code: 'BLOB_UPLOAD_INVALID',
                message: 'upload request exceeded its writer deadline',
              },
            ],
          }),
        );
        expect(cancelled).toBe(true);
        yield* Effect.promise(async () => {
          await expect(
            testEnv.DB.prepare('SELECT byte_offset FROM docker_uploads WHERE id = ?')
              .bind(upload.id)
              .first(),
          ).resolves.toEqual({ byte_offset: 0 });
          const key = await testEnv.DB.prepare('SELECT r2_key FROM docker_uploads WHERE id = ?')
            .bind(upload.id)
            .first<{ r2_key: string }>();
          await expect(
            testEnv.BUCKET.list({ prefix: `${key?.r2_key}.chunks/` }),
          ).resolves.toMatchObject({
            objects: [],
          });
        });
      }),
  );

  effectIt.effect('ends the session of a single-request upload that stalls', () =>
    Effect.gen(function* () {
      // Only supplies a credential; its own session stays open.
      const other = yield* Effect.promise(() => startUpload('stalled-monolithic'));
      const digest = yield* Effect.promise(() => sha256Digest('never completed'));
      let reads = 0;
      let notifyStalled: (() => void) | undefined;
      const stalled = new Promise<void>((resolve) => {
        notifyStalled = resolve;
      });
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          reads += 1;
          if (reads === 1) {
            controller.enqueue(new Uint8Array(1024));
            return Promise.resolve();
          }

          notifyStalled?.();
          return new Promise<void>(() => {});
        },
      });
      const request = new Request(
        `http://localhost/v2/team/stalled-monolithic/blobs/uploads/?digest=${digest}`,
        { method: 'POST', headers: other.headers, body, duplex: 'half' } as RequestInit,
      );
      const served = yield* dockerHttpApp([underV2(uploadRoute)]).pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(request),
        ),
        Effect.provideService(BackgroundWork, BackgroundWork.fromExecutionContext(undefined)),
        Effect.provide(
          Layer.fresh(
            makeDockerLayer({ ...routeEnv, BUCKET: bucketForInterruptedWrites(testEnv.BUCKET) }),
          ),
        ),
        Effect.interruptible,
        Effect.forkChild,
      );
      yield* Effect.promise(() => stalled);
      yield* Effect.yieldNow;
      yield* TestClock.adjust(`${MAX_UPLOAD_WRITER_SECONDS} seconds`);

      const result = yield* Fiber.join(served);
      expect(result.status).toBe(400);
      const sessions = yield* Effect.promise(() =>
        testEnv.DB.prepare(
          "SELECT id, status FROM docker_uploads WHERE repository_name = 'team/stalled-monolithic'",
        ).all<{ id: string; status: string }>(),
      );
      expect(sessions.results).toHaveLength(2);
      expect(sessions.results).toContainEqual({ id: other.id, status: 'started' });
      expect(sessions.results.find((session) => session.id !== other.id)?.status).toBe('cancelled');
    }),
  );
});

describe('Docker upload commit retries', () => {
  beforeAll(applyDockerTestMigrations);

  it('answers 201 to both of two concurrent same-PUT retries after a 503', async () => {
    const upload = await frozenUpload('concurrent');
    let inner: Response | undefined;
    // Retry B runs to completion while retry A is about to end the session.
    const racing = beforeD1Statement(
      testEnv,
      (query) => query.includes("SET status = 'committed'"),
      async () => {
        inner = await upload.put(upload.bytes);
      },
    );
    const outer = await upload.put(upload.bytes, { DB: racing.DB });
    for (const response of [inner, outer]) {
      expect(response?.status).toBe(201);
      expect(response?.headers.get('Docker-Content-Digest')).toBe(upload.digest);
      expect(response?.headers.get('Location')).toBe(
        `/v2/${upload.repository}/blobs/${upload.digest}`,
      );
    }

    await expect(upload.session()).resolves.toMatchObject({
      status: 'committed',
      byte_offset: upload.bytes.length,
    });
    const blob = await fetchDocker(`/v2/${upload.repository}/blobs/${upload.digest}`, {
      headers: upload.headers,
    });
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(upload.bytes);
  });

  for (const read of [1, 2]) {
    it(`answers 201 when another retry commits before chunk read ${read}`, async () => {
      const upload = await frozenUpload(`read-race-${read}`);
      const id = upload.location.split('/').at(-1) ?? '';
      const session = await testEnv.DB.prepare('SELECT r2_key FROM docker_uploads WHERE id = ?')
        .bind(id)
        .first<{ r2_key: string }>();
      const split = Math.floor(upload.bytes.length / 2);
      const pieces = [upload.bytes.slice(0, split), upload.bytes.slice(split)];
      const chunks = pieces.map((bytes, index) => ({
        key: `${session?.r2_key}.chunks/race-${index}`,
        size: bytes.length,
        offset: index === 0 ? 0 : split,
      }));
      await Promise.all(
        chunks.map((chunk, index) =>
          testEnv.BUCKET.put(chunk.key, pieces[index] ?? new Uint8Array()),
        ),
      );

      await testEnv.DB.prepare('UPDATE docker_uploads SET r2_chunks_json = ? WHERE id = ?')
        .bind(JSON.stringify(chunks), id)
        .run();
      let reads = 0;
      let inner: Response | undefined;
      const bucket = wrapBucketGet(bucketForInterruptedWrites(testEnv.BUCKET), async (key) => {
        if (key.includes('.chunks/') && ++reads === read) {
          inner = await upload.put(upload.bytes);
        }
      });
      const outer = await upload.put(upload.bytes, { BUCKET: bucket });
      for (const response of [inner, outer]) {
        expect(response?.status).toBe(201);
        expect(response?.headers.get('Docker-Content-Digest')).toBe(upload.digest);
        expect(response?.headers.get('Location')).toBe(
          `/v2/${upload.repository}/blobs/${upload.digest}`,
        );
      }

      await expect(upload.session()).resolves.toMatchObject({ status: 'committed' });
      const blob = await fetchDocker(`/v2/${upload.repository}/blobs/${upload.digest}`, {
        headers: upload.headers,
      });
      expect(new Uint8Array(await blob.arrayBuffer())).toEqual(upload.bytes);
    });
  }

  it('answers 201 when another retry commits between the two session reads of this one', async () => {
    const upload = await frozenUpload('snapshot-race');
    let inner: Response | undefined;
    // Reads of the session: the route's, the commit's first and its post-freeze
    // snapshot. The winner commits (and drops the chunks) right before the third.
    const racing = beforeD1Statement(
      testEnv,
      (query) => query.includes('FROM docker_uploads') && query.includes('r2_parts_json'),
      async () => {
        inner = await upload.put(upload.bytes);
      },
      3,
    );
    const outer = await upload.put(upload.bytes, { DB: racing.DB });
    for (const response of [inner, outer]) {
      expect(response?.status).toBe(201);
      expect(response?.headers.get('Docker-Content-Digest')).toBe(upload.digest);
      expect(response?.headers.get('Location')).toBe(
        `/v2/${upload.repository}/blobs/${upload.digest}`,
      );
    }

    await expect(upload.session()).resolves.toMatchObject({ status: 'committed' });
    const blob = await fetchDocker(`/v2/${upload.repository}/blobs/${upload.digest}`, {
      headers: upload.headers,
    });
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(upload.bytes);
  });

  it('answers 404 when another retry commits and the blob is deleted before this one reads its chunks', async () => {
    const upload = await frozenUpload('unlinked-read');
    let raced = false;
    const bucket = wrapBucketGet(bucketForInterruptedWrites(testEnv.BUCKET), async (key) => {
      if (key.includes('.chunks/') && !raced) {
        raced = true;
        await commitAndDelete(upload);
      }
    });
    const outer = await upload.put(upload.bytes, { BUCKET: bucket });

    expect(raced).toBe(true);
    expect(outer.status).toBe(404);
    await expect(outer.json()).resolves.toMatchObject({
      errors: [{ code: 'BLOB_UPLOAD_UNKNOWN' }],
    });
    const head = await fetchDocker(`/v2/${upload.repository}/blobs/${upload.digest}`, {
      method: 'HEAD',
      headers: upload.headers,
    });
    expect(head.status).toBe(404);
  });

  it('answers 404 when another retry commits and the blob is deleted before this one ends the session', async () => {
    const upload = await frozenUpload('unlinked-terminal');
    let raced = false;
    const racing = beforeD1Statement(
      testEnv,
      (query) => query.includes("SET status = 'committed'"),
      async () => {
        raced = true;
        await commitAndDelete(upload);
      },
    );
    const outer = await upload.put(upload.bytes, { DB: racing.DB });

    expect(raced).toBe(true);
    expect(outer.status).toBe(404);
    await expect(outer.json()).resolves.toMatchObject({
      errors: [{ code: 'BLOB_UPLOAD_UNKNOWN' }],
    });
    const head = await fetchDocker(`/v2/${upload.repository}/blobs/${upload.digest}`, {
      method: 'HEAD',
      headers: upload.headers,
    });
    expect(head.status).toBe(404);
  });

  it('answers 404 to a replayed committed PUT once the repository no longer links the blob', async () => {
    const upload = await frozenUpload('unlinked');
    expect((await upload.put(upload.bytes)).status).toBe(201);
    const deleted = await fetchDocker(
      `/v2/${upload.repository}/blobs/${upload.digest}`,
      { method: 'DELETE', headers: upload.headers },
      { DOCKER_ENABLE_DELETE: 'true' },
    );
    expect(deleted.status).toBe(202);

    const replay = await upload.put(upload.bytes);
    expect(replay.status).toBe(404);
    await expect(replay.json()).resolves.toMatchObject({
      errors: [{ code: 'BLOB_UPLOAD_UNKNOWN' }],
    });
    const head = await fetchDocker(`/v2/${upload.repository}/blobs/${upload.digest}`, {
      method: 'HEAD',
      headers: upload.headers,
    });
    expect(head.status).toBe(404);
  });

  it('refuses a retry with another digest with 416 and leaves the frozen session unchanged', async () => {
    const upload = await frozenUpload('other-digest');
    const frozen = await upload.session();
    expect(frozen).toEqual({
      status: 'receiving',
      byte_offset: upload.bytes.length,
      expected_digest: upload.digest,
      commit_final_size: upload.bytes.length,
    });
    const other = await sha256Digest('another blob');
    const refused = await upload.put(upload.bytes, {}, other);
    expect(refused.status).toBe(416);
    await expect(refused.json()).resolves.toMatchObject({
      errors: [{ code: 'BLOB_UPLOAD_INVALID' }],
    });
    expect(refused.headers.get('Range')).toBe(`0-${upload.bytes.length - 1}`);
    await expect(upload.session()).resolves.toEqual(frozen);
    expect((await upload.put(upload.bytes)).status).toBe(201);
  });

  it('refuses a PATCH that lands after the final PUT froze the session, and commits the frozen bytes', async () => {
    const upload = await frozenUpload('late-patch');
    let patch: Response | undefined;
    // The PATCH arrives after the retry republished the frozen chunks, before it ends the session.
    const racing = beforeD1Statement(
      testEnv,
      (query) => query.includes("SET status = 'committed'"),
      async () => {
        patch = await fetchDocker(upload.location, {
          method: 'PATCH',
          headers: { ...upload.headers, 'Content-Length': '1' },
          body: new Uint8Array([1]),
        });
      },
    );
    const commit = await upload.put(new Uint8Array(), { DB: racing.DB });

    expect(patch?.status).toBe(416);
    expect(commit.status).toBe(201);
    expect(commit.headers.get('Docker-Content-Digest')).toBe(upload.digest);
    await expect(upload.session()).resolves.toMatchObject({
      status: 'committed',
      byte_offset: upload.bytes.length,
    });
    const blob = await fetchDocker(`/v2/${upload.repository}/blobs/${upload.digest}`, {
      headers: upload.headers,
    });
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(upload.bytes);
  });

  it('keeps upload R2 keys disjoint even when a colliding repository embeds another upload UUID', async () => {
    const credential = await seedDockerCredential('upload-key-collision', {
      scopes: [
        { action: 'pull', target: 'team/*' },
        { action: 'push', target: 'team/*' },
      ],
    });
    const firstHeaders = await dockerBearerHeader(credential, ['repository:team/app:pull,push']);
    const first = await fetchDocker('/v2/team/app/blobs/uploads/', {
      method: 'POST',
      headers: firstHeaders,
    });
    expect(first.status).toBe(202);
    const firstId = first.headers.get('Docker-Upload-UUID') ?? '';
    const collidingRepo = `team/app/${firstId}/data.chunks`;
    const collidingHeaders = await dockerBearerHeader(credential, [
      `repository:${collidingRepo}:pull,push`,
    ]);
    const second = await fetchDocker(`/v2/${collidingRepo}/blobs/uploads/`, {
      method: 'POST',
      headers: collidingHeaders,
    });
    expect(second.status).toBe(202);
    const secondId = second.headers.get('Docker-Upload-UUID') ?? '';
    const rows = await testEnv.DB.prepare(
      'SELECT id, r2_key FROM docker_uploads WHERE id IN (?, ?)',
    )
      .bind(firstId, secondId)
      .all<{ id: string; r2_key: string }>();
    const byId = new Map(rows.results.map((row) => [row.id, row.r2_key]));
    const firstKey = byId.get(firstId) ?? '';
    const secondKey = byId.get(secondId) ?? '';
    expect(firstKey).toBe(`docker/uploads/${firstId}/data`);
    expect(secondKey).toBe(`docker/uploads/${secondId}/data`);
    expect(secondKey.startsWith(`${firstKey}.chunks/`)).toBe(false);
  });

  it('rejects expired uploads immediately before scheduled cleanup and caps active uploads per credential', async () => {
    const credential = await seedDockerCredential('upload-expiry-and-cap', {
      scopes: [
        { action: 'pull', target: 'team/expiry-cap' },
        { action: 'push', target: 'team/expiry-cap' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/expiry-cap:pull,push']);
    const started = await fetchDocker('/v2/team/expiry-cap/blobs/uploads/', {
      method: 'POST',
      headers,
    });
    expect(started.status).toBe(202);
    const expiredLocation = started.headers.get('Location') ?? '';
    const expiredId = started.headers.get('Docker-Upload-UUID') ?? '';
    // Expire the row without running scheduled cleanup.
    await testEnv.DB.prepare('UPDATE docker_uploads SET expires_at = 1 WHERE id = ?')
      .bind(expiredId)
      .run();

    expect((await fetchDocker(expiredLocation, { headers })).status).toBe(404);
    expect(
      (
        await fetchDocker(expiredLocation, {
          method: 'PATCH',
          headers: { ...headers, 'Content-Length': '3' },
          body: new TextEncoder().encode('abc'),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetchDocker(`${expiredLocation}?digest=${await sha256Digest('abc')}`, {
          method: 'PUT',
          headers,
        })
      ).status,
    ).toBe(404);
    expect((await fetchDocker(expiredLocation, { method: 'DELETE', headers })).status).toBe(404);

    // Expired rows do not count toward the per-credential active upload cap.
    const startedUploads = await Promise.all(
      Array.from({ length: MAX_ACTIVE_UPLOADS_PER_CREDENTIAL }, () =>
        fetchDocker('/v2/team/expiry-cap/blobs/uploads/', {
          method: 'POST',
          headers,
        }),
      ),
    );
    for (const response of startedUploads) {
      expect(response.status).toBe(202);
    }

    const firstActiveLocation = startedUploads[0]?.headers.get('Location') ?? '';

    const overflow = await fetchDocker('/v2/team/expiry-cap/blobs/uploads/', {
      method: 'POST',
      headers,
    });
    expect(overflow.status).toBe(429);
    await expect(overflow.json()).resolves.toMatchObject({
      errors: [{ code: 'TOOMANYREQUESTS' }],
    });

    // Cancelling one active session frees a slot immediately.
    expect((await fetchDocker(firstActiveLocation, { method: 'DELETE', headers })).status).toBe(
      204,
    );
    expect(
      (await fetchDocker('/v2/team/expiry-cap/blobs/uploads/', { method: 'POST', headers })).status,
    ).toBe(202);
  });

  it('does not leak cross-repository blob existence via mismatched monolithic commits', async () => {
    const privateCred = await seedDockerCredential('oracle-private', {
      scopes: [
        { action: 'pull', target: 'team/private-oracle' },
        { action: 'push', target: 'team/private-oracle' },
      ],
    });
    const privateHeaders = await dockerBearerHeader(privateCred, [
      'repository:team/private-oracle:pull,push',
    ]);
    const secretBytes = new TextEncoder().encode('confidential-layer-bytes');
    const secretDigest = await sha256Digest('confidential-layer-bytes');
    const absentDigest = await sha256Digest('definitely-not-stored');

    const seeded = await fetchDocker(
      `/v2/team/private-oracle/blobs/uploads/?digest=${secretDigest}`,
      {
        method: 'POST',
        headers: { ...privateHeaders, 'Content-Length': String(secretBytes.byteLength) },
        body: secretBytes,
      },
    );
    expect(seeded.status).toBe(201);

    const attackerCred = await seedDockerCredential('oracle-attacker', {
      scopes: [
        { action: 'pull', target: 'team/attacker-oracle' },
        { action: 'push', target: 'team/attacker-oracle' },
      ],
    });
    const attackerHeaders = await dockerBearerHeader(attackerCred, [
      'repository:team/attacker-oracle:pull,push',
    ]);

    const hitSpy = spyOnR2(testEnv);
    const missSpy = spyOnR2(testEnv);
    const hitProbe = await fetchDocker(
      `/v2/team/attacker-oracle/blobs/uploads/?digest=${secretDigest}`,
      {
        method: 'POST',
        headers: { ...attackerHeaders, 'Content-Length': '0' },
      },
      { BUCKET: hitSpy.env.BUCKET },
    );
    const missProbe = await fetchDocker(
      `/v2/team/attacker-oracle/blobs/uploads/?digest=${absentDigest}`,
      {
        method: 'POST',
        headers: { ...attackerHeaders, 'Content-Length': '0' },
      },
      { BUCKET: missSpy.env.BUCKET },
    );

    expect(hitProbe.status).toBe(400);
    expect(missProbe.status).toBe(400);
    // Neither mismatched commit writes any blob object to R2 regardless of global existence.
    expect(hitSpy.putKeys.filter((key) => key.startsWith('docker/blobs/'))).toEqual([]);
    expect(missSpy.putKeys.filter((key) => key.startsWith('docker/blobs/'))).toEqual([]);

    // Uploading the actual matching bytes succeeds and reuses the stored blob without a second R2 put.
    const validSpy = spyOnR2(testEnv);
    const validCommit = await fetchDocker(
      `/v2/team/attacker-oracle/blobs/uploads/?digest=${secretDigest}`,
      {
        method: 'POST',
        headers: { ...attackerHeaders, 'Content-Length': String(secretBytes.byteLength) },
        body: secretBytes,
      },
      { BUCKET: validSpy.env.BUCKET },
    );
    expect(validCommit.status).toBe(201);
    expect(validSpy.putKeys.filter((key) => key.startsWith('docker/blobs/'))).toEqual([]);
  });
});

/**
 * The env `fetchDocker` serves requests with.
 */
const routeEnv = {
  ...testEnv,
  DOCKER_REQUIRE_AUTH: 'true',
  DOCKER_REGISTRY_PUBLIC_URL: 'https://docker.example.test',
  DOCKER_REGISTRY_SERVICE: 'docker.example.test',
  DOCKER_BEARER_TTL_SECONDS: '900',
};

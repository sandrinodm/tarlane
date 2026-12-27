import { beforeAll, describe, expect, it } from 'vitest';

import { runDockerCleanup } from '../../storage/cleanup/index.ts';
import { sha256Digest } from '../../test/bytes.ts';
import { afterD1Statement, beforeD1Statement } from '../../test/d1-spy.ts';
import {
  applyDockerTestMigrations,
  dockerBearerHeader,
  fetchDocker,
  seedDockerCredential,
  testEnv,
} from '../../test/docker-auth.ts';
import { runDocker } from '../../test/run.ts';

const DAY_SECONDS = 24 * 60 * 60;

describe('blobs collected while a request uses them', () => {
  beforeAll(applyDockerTestMigrations);

  it.each(['POST', 'PUT'])(
    'stores a blob again when it vanishes before a %s links it',
    async (method) => {
      const { repository, headers } = await setUp();
      const bytes = new TextEncoder().encode(`collected ${repository}`);
      const digest = await storeUnlinkedBlob(repository, headers, bytes);
      const uploads = `/v2/${repository}/blobs/uploads/`;
      const target = method === 'POST' ? uploads : await startUpload(repository, headers);
      let collected = 0;
      const env = beforeD1Statement(
        testEnv,
        (sql) => sql.includes('INSERT OR IGNORE INTO docker_repository_blobs'),
        async () => {
          collected += 1;
          await testEnv.DB.prepare('DELETE FROM docker_blobs WHERE digest = ?').bind(digest).run();
        },
      );
      const response = await fetchDocker(
        `${target}?digest=${digest}`,
        { method, headers, body: bytes },
        { DB: env.DB },
      );
      expect(response.status).toBe(201);
      expect(collected).toBe(1);
      const read = await fetchDocker(`/v2/${repository}/blobs/${digest}`, { headers });
      expect(await read.text()).toBe(`collected ${repository}`);
    },
  );

  it('starts an upload when the source blob vanishes before the mount', async () => {
    const { repository, headers } = await setUp();
    const bytes = new TextEncoder().encode(`mounted ${repository}`);
    const digest = await storeUnlinkedBlob(repository, headers, bytes);
    await testEnv.DB.prepare(
      'INSERT INTO docker_repository_blobs (repository_name, blob_digest) VALUES (?, ?)',
    )
      .bind(repository, digest)
      .run();
    const target = `${repository}-copy`;
    const env = beforeD1Statement(
      testEnv,
      (sql) => sql.includes('INSERT INTO docker_repository_blobs'),
      async () => {
        await testEnv.DB.prepare('DELETE FROM docker_blobs WHERE digest = ?').bind(digest).run();
      },
    );
    const response = await fetchDocker(
      `/v2/${target}/blobs/uploads/?mount=${digest}&from=${repository}`,
      { method: 'POST', headers },
      { DB: env.DB },
    );
    expect(response.status).toBe(202);
  });

  it('records its own object when a row with missing bytes is collected meanwhile', async () => {
    const { repository, headers } = await setUp();
    const bytes = new TextEncoder().encode(`replaced ${repository}`);
    const digest = await storeUnlinkedBlob(repository, headers, bytes);
    const row = await testEnv.DB.prepare('SELECT r2_key FROM docker_blobs WHERE digest = ?')
      .bind(digest)
      .first<{ r2_key: string }>();
    await testEnv.BUCKET.delete(row?.r2_key ?? '');
    const env = afterD1Statement(
      testEnv,
      (sql) => sql.includes('SELECT r2_key FROM docker_blobs WHERE digest = ?'),
      async () => {
        const uploading = await testEnv.DB.prepare(
          "SELECT 1 FROM docker_object_deletions WHERE object_key LIKE 'docker/blobs/%' AND claimed_at IS NULL AND created_at > unixepoch()",
        ).first();
        if (uploading !== null) {
          await testEnv.DB.prepare('DELETE FROM docker_blobs WHERE digest = ? AND r2_key = ?')
            .bind(digest, row?.r2_key ?? '')
            .run();
        }
      },
    );
    const response = await fetchDocker(
      `/v2/${repository}/blobs/uploads/?digest=${digest}`,
      { method: 'POST', headers, body: bytes },
      { DB: env.DB },
    );
    expect(response.status).toBe(201);
    const read = await fetchDocker(`/v2/${repository}/blobs/${digest}`, { headers });
    expect(await read.text()).toBe(`replaced ${repository}`);
  });
});

describe('expired upload sessions', () => {
  beforeAll(applyDockerTestMigrations);

  it('sweeps routine chunks without reporting a leak and keeps a failed status', async () => {
    const { repository, headers } = await setUp();
    const abandoned = await startUpload(repository, headers);
    await fetchDocker(abandoned, { method: 'PATCH', headers, body: 'abandoned chunk' });
    const failed = await startUpload(repository, headers);
    const mismatch = await fetchDocker(`${failed}?digest=sha256:${'a'.repeat(64)}`, {
      method: 'PUT',
      headers,
      body: 'other bytes',
    });
    expect(mismatch.status).toBe(400);

    const later = Math.floor(Date.now() / 1000) + DAY_SECONDS + 2;
    const result = await runDocker(testEnv, runDockerCleanup(later));
    expect(result).toMatchObject({ reconciledObjects: 0 });
    await expect(uploadStatus(abandoned)).resolves.toBe('cancelled');
    await expect(uploadStatus(failed)).resolves.toBe('failed');
    const chunks = await testEnv.BUCKET.list({ prefix: 'docker/uploads/' });
    expect(chunks.objects).toEqual([]);
  });
});

describe('inverted Content-Range', () => {
  beforeAll(applyDockerTestMigrations);

  it('refuses a range that ends before it starts, with and without a length', async () => {
    const { repository, headers } = await setUp();
    const upload = await startUpload(repository, headers);
    await fetchDocker(upload, { method: 'PATCH', headers, body: '12345' });
    const streamed = await fetchDocker(upload, {
      method: 'PATCH',
      headers: { ...headers, 'Content-Range': '5-2' },
      body: new Blob(['test']).stream(),
    });
    expect(streamed.status).toBe(416);
    const empty = await fetchDocker(upload, {
      method: 'PATCH',
      headers: { ...headers, 'Content-Range': '5-4', 'Content-Length': '0' },
      body: '',
    });
    expect(empty.status).toBe(416);
    expect(empty.headers.get('Range')).toBe('0-4');
  });
});

/**
 * Seeds an administrator's credential and a new repository name.
 */
async function setUp() {
  const repository = `team/race-${crypto.randomUUID()}`;
  const credential = await seedDockerCredential(repository, {
    scopes: [
      { action: 'pull', target: '*' },
      { action: 'push', target: '*' },
    ],
  });
  const headers = await dockerBearerHeader(credential, [
    `repository:${repository}:pull,push`,
    `repository:${repository}-copy:pull,push`,
  ]);
  return { repository, headers };
}

/**
 * Pushes a blob and removes its link, as after a blob delete.
 */
async function storeUnlinkedBlob(
  repository: string,
  headers: Record<string, string>,
  bytes: Uint8Array,
): Promise<string> {
  const digest = await sha256Digest(bytes);
  const response = await fetchDocker(`/v2/${repository}/blobs/uploads/?digest=${digest}`, {
    method: 'POST',
    headers,
    body: bytes,
  });
  expect(response.status).toBe(201);
  await testEnv.DB.prepare('DELETE FROM docker_repository_blobs WHERE blob_digest = ?')
    .bind(digest)
    .run();
  return digest;
}

/**
 * Starts an upload session and returns its path.
 */
async function startUpload(repository: string, headers: Record<string, string>): Promise<string> {
  const response = await fetchDocker(`/v2/${repository}/blobs/uploads/`, {
    method: 'POST',
    headers,
  });
  return response.headers.get('Location') ?? '';
}

/**
 * Stored status of an upload session.
 */
async function uploadStatus(path: string): Promise<string | undefined> {
  const row = await testEnv.DB.prepare('SELECT status FROM docker_uploads WHERE id = ?')
    .bind(path.split('/').at(-1) ?? '')
    .first<{ status: string }>();
  return row?.status;
}

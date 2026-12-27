import { Schema } from 'effect';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { dockerBlobKey } from '../../storage/objects/keys.ts';
import {
  applyDockerTestMigrations,
  dockerBearerHeader,
  fetchDocker,
  seedDockerCredential,
  testEnv,
} from '../../test/docker-auth.ts';

const parseAuditPayload = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

describe('Docker blob routes', () => {
  beforeAll(applyDockerTestMigrations);

  it('serves linked blobs with Docker digest headers', async () => {
    const credential = await seedDockerCredential('blob-route-reader', {
      scopes: [{ action: 'pull', target: 'team/api' }],
    });
    const body = new TextEncoder().encode('blob contents');
    const digest = await digestForBytes(body);
    await seedRepositoryBlob('team/api', digest, body);

    const headers = await dockerBearerHeader(credential, ['repository:team/api:pull']);
    const head = await fetchDocker(`/v2/team/api/blobs/${digest}`, { method: 'HEAD', headers });
    const get = await fetchDocker(`/v2/team/api/blobs/${digest}`, { headers });

    expect(head.status).toBe(200);
    expect(head.headers.get('Docker-Content-Digest')).toBe(digest);
    expect(head.headers.get('Content-Length')).toBe(String(body.byteLength));
    expect(new TextDecoder().decode(await head.arrayBuffer())).toBe('');

    expect(get.status).toBe(200);
    expect(get.headers.get('Docker-Content-Digest')).toBe(digest);
    expect(get.headers.get('Content-Length')).toBe(String(body.byteLength));
    expect(new TextDecoder().decode(await get.arrayBuffer())).toBe('blob contents');

    // Pull bookkeeping is written after the response.
    await vi.waitFor(async () => {
      const audit = await testEnv.DB.prepare(
        "SELECT event_type, actor_token_kind, actor_token_ref, artifact_name, artifact_reference, payload_json FROM audit_logs WHERE event_type = 'docker.blob.pull' AND artifact_reference = ?",
      )
        .bind(digest)
        .first<{
          event_type: string;
          actor_token_kind: string | null;
          actor_token_ref: string | null;
          artifact_name: string;
          artifact_reference: string;
          payload_json: string;
        }>();
      const blob = await testEnv.DB.prepare(
        'SELECT last_pulled_at FROM docker_blobs WHERE digest = ?',
      )
        .bind(digest)
        .first<{ last_pulled_at: number | null }>();

      expect(audit).toMatchObject({
        event_type: 'docker.blob.pull',
        actor_token_kind: 'docker',
        actor_token_ref: credential.id,
        artifact_name: 'team/api',
        artifact_reference: digest,
      });
      expect(parseAuditPayload(audit?.payload_json ?? '{}')).toMatchObject({ digest });
      expect(blob?.last_pulled_at).toEqual(expect.any(Number));
    });
  });

  it('serves byte ranges of linked blobs', async () => {
    const credential = await seedDockerCredential('blob-route-range', {
      scopes: [{ action: 'pull', target: 'team/range' }],
    });
    const body = new TextEncoder().encode('0123456789');
    const digest = await digestForBytes(body);
    await seedRepositoryBlob('team/range', digest, body);
    const headers = await dockerBearerHeader(credential, ['repository:team/range:pull']);
    const partial = await fetchDocker(`/v2/team/range/blobs/${digest}`, {
      headers: { ...headers, Range: 'bytes=2-5' },
    });
    const suffix = await fetchDocker(`/v2/team/range/blobs/${digest}`, {
      headers: { ...headers, Range: 'bytes=-3' },
    });
    const outOfRange = await fetchDocker(`/v2/team/range/blobs/${digest}`, {
      headers: { ...headers, Range: 'bytes=20-' },
    });

    const stale = await fetchDocker(`/v2/team/range/blobs/${digest}`, {
      headers: { ...headers, Range: 'bytes=2-5', 'If-Range': '"old"' },
    });
    const resume = await fetchDocker(`/v2/team/range/blobs/${digest}`, {
      headers: { ...headers, Range: 'Bytes=2-5', 'If-Range': `"${digest}"` },
    });
    const cached = await fetchDocker(`/v2/team/range/blobs/${digest}`, {
      headers: { ...headers, Range: 'bytes=20-', 'If-None-Match': `"${digest}"` },
    });
    expect(cached.status).toBe(304);
    expect(stale.status).toBe(200);
    expect(new TextDecoder().decode(await stale.arrayBuffer())).toBe('0123456789');
    expect(resume.headers.get('ETag')).toBe(`"${digest}"`);
    expect(resume.status).toBe(206);
    expect(new TextDecoder().decode(await resume.arrayBuffer())).toBe('2345');
    expect(partial.status).toBe(206);
    expect(partial.headers.get('Content-Range')).toBe('bytes 2-5/10');
    expect(new TextDecoder().decode(await partial.arrayBuffer())).toBe('2345');
    expect(suffix.status).toBe(206);
    expect(new TextDecoder().decode(await suffix.arrayBuffer())).toBe('789');
    expect(outOfRange.status).toBe(416);
  });

  it('ignores Range on HEAD requests', async () => {
    const credential = await seedDockerCredential('blob-route-head-range', {
      scopes: [{ action: 'pull', target: 'team/head-range' }],
    });
    const body = new TextEncoder().encode('0123456789');
    const digest = await digestForBytes(body);
    await seedRepositoryBlob('team/head-range', digest, body);
    const headers = await dockerBearerHeader(credential, ['repository:team/head-range:pull']);

    const responses = await Promise.all(
      ['bytes=2-5', 'bytes=20-'].map((range) =>
        fetchDocker(`/v2/team/head-range/blobs/${digest}`, {
          method: 'HEAD',
          headers: { ...headers, Range: range },
        }),
      ),
    );
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Length')).toBe('10');
      expect(response.headers.get('Accept-Ranges')).toBe('bytes');
      expect(response.headers.get('Content-Range')).toBeNull();
    }
  });

  it('unlinks blobs from a repository only when deletes are enabled', async () => {
    const credential = await seedDockerCredential('blob-route-delete', {
      scopes: [
        { action: 'pull', target: 'team/blob-delete' },
        { action: 'delete', target: 'team/blob-delete' },
      ],
    });
    const body = new TextEncoder().encode('delete me');
    const digest = await digestForBytes(body);
    await seedRepositoryBlob('team/blob-delete', digest, body);
    const headers = await dockerBearerHeader(credential, [
      'repository:team/blob-delete:pull,delete',
    ]);
    const disabled = await fetchDocker(`/v2/team/blob-delete/blobs/${digest}`, {
      method: 'DELETE',
      headers,
    });
    const deleted = await fetchDocker(
      `/v2/team/blob-delete/blobs/${digest}`,
      { method: 'DELETE', headers },
      { DOCKER_ENABLE_DELETE: 'true' },
    );
    const read = await fetchDocker(`/v2/team/blob-delete/blobs/${digest}`, { headers });

    expect(disabled.status).toBe(405);
    expect(deleted.status).toBe(202);
    expect(read.status).toBe(404);
    await expect(
      testEnv.DB.prepare(
        "SELECT event_type, actor_type, actor_token_kind, actor_token_ref, target_type, target_id, artifact_kind, artifact_name, artifact_reference, payload_json FROM audit_logs WHERE event_type = 'docker.blob.delete' AND artifact_name = ?",
      )
        .bind('team/blob-delete')
        .first(),
    ).resolves.toMatchObject({
      actor_type: 'token',
      actor_token_kind: 'docker',
      actor_token_ref: credential.id,
      target_type: 'docker_blob',
      target_id: digest,
      artifact_kind: 'docker_image',
      artifact_reference: digest,
      payload_json: JSON.stringify({ digest }),
    });
  });

  it('hides missing blobs and blobs linked only to other repositories', async () => {
    const credential = await seedDockerCredential('blob-route-hidden-reader', {
      scopes: [{ action: 'pull', target: 'team/api' }],
    });
    const body = new TextEncoder().encode('other blob');
    const digest = await digestForBytes(body);
    await seedRepositoryBlob('team/other', digest, body);

    const headers = await dockerBearerHeader(credential, ['repository:team/api:pull']);
    const response = await fetchDocker(`/v2/team/api/blobs/${digest}`, { headers });
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      errors: [{ code: 'BLOB_UNKNOWN' }],
    });
  });

  it('requires pull scope for blob reads', async () => {
    const body = new TextEncoder().encode('secured blob');
    const digest = await digestForBytes(body);
    await seedRepositoryBlob('team/secure', digest, body);

    const response = await fetchDocker(`/v2/team/secure/blobs/${digest}`);
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toContain(
      'scope="repository:team/secure:pull"',
    );
  });

  it('writes docker.blob.pull audit logs for non-zero byte-range reads', async () => {
    const credential = await seedDockerCredential('blob-route-range-audit', {
      scopes: [{ action: 'pull', target: 'team/range-audit' }],
    });
    const body = new TextEncoder().encode('0123456789');
    const digest = await digestForBytes(body);
    await seedRepositoryBlob('team/range-audit', digest, body);
    const headers = await dockerBearerHeader(credential, ['repository:team/range-audit:pull']);

    const background: Array<Promise<unknown>> = [];
    const partial = await fetchDocker(
      `/v2/team/range-audit/blobs/${digest}`,
      { headers: { ...headers, Range: 'bytes=1-' } },
      {},
      background,
    );
    expect(partial.status).toBe(206);
    expect(new TextDecoder().decode(await partial.arrayBuffer())).toBe('123456789');
    await Promise.all(background);

    const audit = await testEnv.DB.prepare(
      "SELECT actor_token_ref, artifact_name, artifact_reference, payload_json FROM audit_logs WHERE event_type = 'docker.blob.pull' AND artifact_name = ? AND artifact_reference = ?",
    )
      .bind('team/range-audit', digest)
      .first<{
        actor_token_ref: string | null;
        artifact_name: string;
        artifact_reference: string;
        payload_json: string;
      }>();
    expect(audit).toMatchObject({
      actor_token_ref: credential.id,
      artifact_name: 'team/range-audit',
      artifact_reference: digest,
    });
    expect(parseAuditPayload(audit?.payload_json ?? '{}')).toEqual({
      digest,
      range: { offset: 1, length: 9 },
    });
  });
});

async function seedRepositoryBlob(repository: string, digest: string, body: Uint8Array) {
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
  )
    .bind(repository, repository)
    .run();
  await testEnv.BUCKET.put(dockerBlobKey(digest, 'seed'), body);
  await testEnv.DB.prepare(
    `
      INSERT OR IGNORE INTO docker_blobs (digest, size, r2_key)
      VALUES (?, ?, ?)
    `,
  )
    .bind(digest, body.byteLength, dockerBlobKey(digest, 'seed'))
    .run();
  await testEnv.DB.prepare(
    `
      INSERT OR IGNORE INTO docker_repository_blobs (repository_name, blob_digest)
      VALUES (?, ?)
    `,
  )
    .bind(repository, digest)
    .run();
}

async function digestForBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  return `sha256:${hex}`;
}

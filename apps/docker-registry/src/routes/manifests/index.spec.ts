import { Schema } from 'effect';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../env.ts';

import { loadManifestAnnotations } from '../../storage/manifests/projection.ts';
import { dockerBlobKey } from '../../storage/objects/keys.ts';
import { beforeD1Statement, countD1Statements } from '../../test/d1-spy.ts';
import {
  applyDockerTestMigrations,
  dockerBearerHeader,
  fetchDocker,
  seedDockerCredential,
  testEnv,
} from '../../test/docker-auth.ts';
import { runDocker } from '../../test/run.ts';

const parseJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

type PushAttemptRow = {
  credential_id: string | null;
  reference: string;
  status: string;
  error_code: string | null;
  error_message: string | null;
  manifest_digest: string | null;
  finished_at: number | null;
};

type ManifestLayerInput = {
  mediaType: string;
  digest: string;
  size: number;
  urls?: Array<string>;
};

describe('Docker manifest routes', () => {
  beforeAll(applyDockerTestMigrations);

  it('stores manifests by tag and serves them by tag or digest', async () => {
    const credential = await seedDockerCredential('manifest-route-pusher', {
      scopes: [
        { action: 'pull', target: 'team/api' },
        { action: 'push', target: 'team/api' },
      ],
    });
    const config = await seedBlob('team/api', 'manifest config');
    const layer = await seedBlob('team/api', 'manifest layer');
    const body = imageManifest(config, layer);
    const bodyBytes = new TextEncoder().encode(JSON.stringify(body));
    const digest = await digestForBytes(bodyBytes);
    const headers = await dockerBearerHeader(credential, ['repository:team/api:pull,push']);
    const put = await fetchDocker('/v2/team/api/manifests/latest', {
      method: 'PUT',
      headers: {
        ...headers,
        'Content-Type': 'application/vnd.oci.image.manifest.v1+json',
      },
      body: bodyBytes,
    });
    const getByTag = await fetchDocker('/v2/team/api/manifests/latest', { headers });
    const headByDigest = await fetchDocker(`/v2/team/api/manifests/${digest}`, {
      method: 'HEAD',
      headers,
    });

    expect(put.status).toBe(201);
    expect(put.headers.get('Docker-Content-Digest')).toBe(digest);
    expect(put.headers.get('Location')).toBe(`/v2/team/api/manifests/${digest}`);
    // Every write stores the object under a key of its own, recorded on the row.
    const stored = await testEnv.DB.prepare(
      "SELECT r2_key FROM docker_manifests WHERE repository_name = 'team/api' AND digest = ?",
    )
      .bind(digest)
      .first<{ r2_key: string }>();
    expect(stored?.r2_key).toMatch(
      new RegExp(`^docker/manifests/team/api/${digest}/[0-9a-f-]+\\.json$`),
    );
    await expect(
      testEnv.BUCKET.get(stored?.r2_key ?? '').then((object) => object?.text()),
    ).resolves.toBe(JSON.stringify(body));

    expect(getByTag.status).toBe(200);
    expect(getByTag.headers.get('Docker-Content-Digest')).toBe(digest);
    expect(getByTag.headers.get('Content-Type')).toContain(
      'application/vnd.oci.image.manifest.v1+json',
    );
    await expect(getByTag.json()).resolves.toEqual(body);

    expect(getByTag.headers.get('ETag')).toBe(`"${digest}"`);
    const cached = await fetchDocker('/v2/team/api/manifests/latest', {
      headers: { ...headers, 'If-None-Match': `"old", W/"${digest}"` },
    });
    expect(cached.status).toBe(304);
    expect(cached.headers.get('ETag')).toBe(`"${digest}"`);
    expect(cached.headers.get('Vary')).toContain('Accept');
    expect(await cached.text()).toBe('');
    expect(headByDigest.status).toBe(200);
    expect(headByDigest.headers.get('Docker-Content-Digest')).toBe(digest);
    expect(await headByDigest.text()).toBe('');
    await expect(
      testEnv.DB.prepare(
        "SELECT event_type, actor_type, actor_token_kind, actor_token_ref, target_type, target_id, artifact_kind, artifact_name, artifact_reference, payload_json FROM audit_logs WHERE event_type = 'docker.manifest.put' AND artifact_name = ?",
      )
        .bind('team/api')
        .first(),
    ).resolves.toMatchObject({
      event_type: 'docker.manifest.put',
      actor_type: 'token',
      actor_token_kind: 'docker',
      actor_token_ref: credential.id,
      target_type: 'docker_manifest',
      target_id: digest,
      artifact_kind: 'docker_image',
      artifact_name: 'team/api',
      artifact_reference: 'latest',
      payload_json: JSON.stringify({ digest }),
    });
    await expect(
      testEnv.DB.prepare(
        "SELECT event_type, actor_token_ref, target_type, target_id, artifact_reference, payload_json FROM audit_logs WHERE event_type = 'docker.tag.create' AND artifact_name = ?",
      )
        .bind('team/api')
        .first(),
    ).resolves.toMatchObject({
      event_type: 'docker.tag.create',
      actor_token_ref: credential.id,
      target_type: 'docker_tag',
      target_id: 'team/api:latest',
      artifact_reference: 'latest',
      payload_json: JSON.stringify({ digest, previousDigest: null }),
    });
    // Pull audits are written after the response.
    await vi.waitFor(async () => {
      await expect(
        testEnv.DB.prepare(
          "SELECT event_type, actor_token_ref, target_type, target_id, artifact_reference, payload_json FROM audit_logs WHERE event_type = 'docker.manifest.pull' AND artifact_name = ?",
        )
          .bind('team/api')
          .first(),
      ).resolves.toMatchObject({
        event_type: 'docker.manifest.pull',
        actor_token_ref: credential.id,
        target_type: 'docker_manifest',
        target_id: digest,
        artifact_reference: 'latest',
        payload_json: JSON.stringify({
          digest,
          requestedReference: 'latest',
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
        }),
      });
      await expect(
        testEnv.DB.prepare(
          "SELECT COUNT(*) AS count FROM audit_logs WHERE event_type = 'docker.manifest.pull' AND artifact_name = ?",
        )
          .bind('team/api')
          .first(),
      ).resolves.toEqual({ count: 1 });
    });
  });

  it('audits tag updates when a tag moves to a different manifest digest', async () => {
    const credential = await seedDockerCredential('manifest-route-tag-update', {
      scopes: [
        { action: 'pull', target: 'team/tag-update' },
        { action: 'push', target: 'team/tag-update' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/tag-update:pull,push']);
    const firstConfig = await seedBlob('team/tag-update', 'first config');
    const firstLayer = await seedBlob('team/tag-update', 'first layer');
    const secondConfig = await seedBlob('team/tag-update', 'second config');
    const secondLayer = await seedBlob('team/tag-update', 'second layer');
    const firstBytes = new TextEncoder().encode(
      JSON.stringify(imageManifest(firstConfig, firstLayer)),
    );
    const secondBytes = new TextEncoder().encode(
      JSON.stringify(imageManifest(secondConfig, secondLayer)),
    );
    const firstDigest = await digestForBytes(firstBytes);
    const secondDigest = await digestForBytes(secondBytes);

    await fetchDocker('/v2/team/tag-update/manifests/latest', {
      method: 'PUT',
      headers: {
        ...headers,
        'Content-Type': 'application/vnd.oci.image.manifest.v1+json',
      },
      body: firstBytes,
    });
    const response = await fetchDocker('/v2/team/tag-update/manifests/latest', {
      method: 'PUT',
      headers: {
        ...headers,
        'Content-Type': 'application/vnd.oci.image.manifest.v1+json',
      },
      body: secondBytes,
    });
    expect(response.status).toBe(201);
    await expect(
      testEnv.DB.prepare(
        "SELECT event_type, target_id, artifact_reference, payload_json FROM audit_logs WHERE event_type = 'docker.tag.update' AND artifact_name = ?",
      )
        .bind('team/tag-update')
        .first(),
    ).resolves.toMatchObject({
      event_type: 'docker.tag.update',
      target_id: 'team/tag-update:latest',
      artifact_reference: 'latest',
      payload_json: JSON.stringify({ digest: secondDigest, previousDigest: firstDigest }),
    });
  });

  it('stores manifests pushed by a sha512 digest reference', async () => {
    const credential = await seedDockerCredential('manifest-route-sha512', {
      scopes: [
        { action: 'pull', target: 'team/sha512' },
        { action: 'push', target: 'team/sha512' },
      ],
    });
    const config = await seedBlob('team/sha512', 'sha512 config');
    const layer = await seedBlob('team/sha512', 'sha512 layer');
    const bytes = new TextEncoder().encode(JSON.stringify(imageManifest(config, layer)));
    const hash = await crypto.subtle.digest('SHA-512', bytes);
    const digest = `sha512:${[...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
    const headers = await dockerBearerHeader(credential, ['repository:team/sha512:pull,push']);
    const put = await fetchDocker(`/v2/team/sha512/manifests/${digest}`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
      body: bytes,
    });
    const get = await fetchDocker(`/v2/team/sha512/manifests/${digest}`, { headers });

    expect(put.status).toBe(201);
    expect(put.headers.get('Docker-Content-Digest')).toBe(digest);
    expect(get.status).toBe(200);
    expect(get.headers.get('Docker-Content-Digest')).toBe(digest);
  });

  it('rejects digest references when the body digest does not match', async () => {
    const credential = await seedDockerCredential('manifest-route-digest-mismatch', {
      scopes: [
        { action: 'pull', target: 'team/mismatch' },
        { action: 'push', target: 'team/mismatch' },
      ],
    });
    const config = await seedBlob('team/mismatch', 'mismatch config');
    const layer = await seedBlob('team/mismatch', 'mismatch layer');
    const headers = await dockerBearerHeader(credential, ['repository:team/mismatch:pull,push']);
    const response = await fetchDocker(`/v2/team/mismatch/manifests/sha256:${'0'.repeat(64)}`, {
      method: 'PUT',
      headers: {
        ...headers,
        'Content-Type': 'application/vnd.oci.image.manifest.v1+json',
      },
      body: JSON.stringify(imageManifest(config, layer)),
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ errors: [{ code: 'DIGEST_INVALID' }] });
  });

  it('rejects manifests that reference missing blobs', async () => {
    const credential = await seedDockerCredential('manifest-route-missing-blob', {
      scopes: [
        { action: 'pull', target: 'team/missing' },
        { action: 'push', target: 'team/missing' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/missing:pull,push']);
    const response = await fetchDocker('/v2/team/missing/manifests/latest', {
      method: 'PUT',
      headers: {
        ...headers,
        'Content-Type': 'application/vnd.oci.image.manifest.v1+json',
      },
      body: JSON.stringify(imageManifest(`sha256:${'a'.repeat(64)}`, `sha256:${'b'.repeat(64)}`)),
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      errors: [{ code: 'MANIFEST_BLOB_UNKNOWN' }],
    });
  });

  it('records failed manifest pushes without changing the response', async () => {
    const credential = await seedDockerCredential('manifest-route-failed-push', {
      scopes: [
        { action: 'pull', target: 'team/failed-push' },
        { action: 'push', target: 'team/failed-push' },
      ],
    });
    await seedRepository('team/failed-push');
    const headers = await dockerBearerHeader(credential, ['repository:team/failed-push:pull,push']);
    const background: Array<Promise<unknown>> = [];
    const response = await fetchDocker(
      '/v2/team/failed-push/manifests/v1',
      {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
        body: JSON.stringify(imageManifest(`sha256:${'a'.repeat(64)}`, `sha256:${'b'.repeat(64)}`)),
      },
      {},
      background,
    );
    await Promise.all(background);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      errors: [{ code: 'MANIFEST_BLOB_UNKNOWN' }],
    });
    await expect(pushAttempts('team/failed-push')).resolves.toMatchObject({
      results: [
        {
          credential_id: credential.id,
          reference: 'v1',
          status: 'failed',
          error_code: 'MANIFEST_BLOB_UNKNOWN',
          error_message: 'manifest references unknown blobs',
          manifest_digest: null,
          finished_at: expect.any(Number),
        },
      ],
    });
  });

  it('records no attempt and creates no repository for a failed push to an unknown repository', async () => {
    const credential = await seedDockerCredential('manifest-route-unknown-repo', {
      scopes: [
        { action: 'pull', target: 'team/unknown-repo' },
        { action: 'push', target: 'team/unknown-repo' },
      ],
    });
    const headers = await dockerBearerHeader(credential, [
      'repository:team/unknown-repo:pull,push',
    ]);
    const background: Array<Promise<unknown>> = [];
    const response = await fetchDocker(
      '/v2/team/unknown-repo/manifests/v1',
      {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
        body: JSON.stringify(imageManifest(`sha256:${'a'.repeat(64)}`, `sha256:${'b'.repeat(64)}`)),
      },
      {},
      background,
    );
    await Promise.all(background);

    expect(response.status).toBe(400);
    expect((await pushAttempts('team/unknown-repo')).results).toEqual([]);
    await expect(
      testEnv.DB.prepare('SELECT name FROM docker_repositories WHERE name = ?')
        .bind('team/unknown-repo')
        .first(),
    ).resolves.toBeNull();
  });

  it('records the 413 and TAG_INVALID error codes and truncates long error text', async () => {
    const credential = await seedDockerCredential('manifest-route-failed-codes', {
      scopes: [
        { action: 'pull', target: 'team/failed-codes' },
        { action: 'push', target: 'team/failed-codes' },
      ],
    });
    await seedRepository('team/failed-codes');
    const headers = await dockerBearerHeader(credential, [
      'repository:team/failed-codes:pull,push',
    ]);
    const contentType = 'application/vnd.oci.image.manifest.v1+json';
    const tooLarge: Array<Promise<unknown>> = [];
    const large = await fetchDocker(
      '/v2/team/failed-codes/manifests/too-large',
      {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': contentType },
        body: '{"schemaVersion":2}',
      },
      { MAX_MANIFEST_BYTES: '3' },
      tooLarge,
    );
    await Promise.all(tooLarge);
    expect(large.status).toBe(413);

    const config = await seedBlob('team/failed-codes', 'codes config');
    const layer = await seedBlob('team/failed-codes', 'codes layer');
    const bytes = new TextEncoder().encode(JSON.stringify(imageManifest(config, layer)));
    const badTag = 'x'.repeat(300);
    const tagInvalid: Array<Promise<unknown>> = [];
    const invalid = await fetchDocker(
      `/v2/team/failed-codes/manifests/${await digestForBytes(bytes)}?tag=${badTag}`,
      { method: 'PUT', headers: { ...headers, 'Content-Type': contentType }, body: bytes },
      {},
      tagInvalid,
    );
    await Promise.all(tagInvalid);
    expect(invalid.status).toBe(400);

    const rows = (await pushAttempts('team/failed-codes')).results;
    expect(
      rows.map((row) => row.error_code ?? '').toSorted((left, right) => left.localeCompare(right)),
    ).toEqual(['MANIFEST_INVALID', 'TAG_INVALID']);
    for (const row of rows) {
      expect(row.reference.length).toBeLessThanOrEqual(256);
      expect((row.error_message ?? '').length).toBeLessThanOrEqual(256);
    }

    expect(rows.find((row) => row.error_code === 'TAG_INVALID')?.error_message).toHaveLength(256);
  });

  it('leaves the response unchanged when the failed push record cannot be written', async () => {
    const credential = await seedDockerCredential('manifest-route-ledger-down', {
      scopes: [
        { action: 'pull', target: 'team/ledger-down' },
        { action: 'push', target: 'team/ledger-down' },
      ],
    });
    await seedRepository('team/ledger-down');
    const headers = await dockerBearerHeader(credential, ['repository:team/ledger-down:pull,push']);
    const failingLedger = beforeD1Statement(
      testEnv,
      (query) => query.includes("'failed'"),
      () => Promise.reject(new Error('ledger unavailable')),
    ).DB;
    const background: Array<Promise<unknown>> = [];
    const response = await fetchDocker(
      '/v2/team/ledger-down/manifests/v1',
      {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
        body: JSON.stringify(imageManifest(`sha256:${'a'.repeat(64)}`, `sha256:${'b'.repeat(64)}`)),
      },
      { DB: failingLedger },
      background,
    );
    await Promise.all(background);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      errors: [{ code: 'MANIFEST_BLOB_UNKNOWN' }],
    });
    expect((await pushAttempts('team/ledger-down')).results).toEqual([]);
  });

  it('rejects manifests that exceed the configured maximum manifest size', async () => {
    const credential = await seedDockerCredential('manifest-route-too-large', {
      scopes: [
        { action: 'pull', target: 'team/manifest-too-large' },
        { action: 'push', target: 'team/manifest-too-large' },
      ],
    });
    const headers = await dockerBearerHeader(credential, [
      'repository:team/manifest-too-large:pull,push',
    ]);
    const response = await fetchDocker(
      '/v2/team/manifest-too-large/manifests/latest',
      {
        method: 'PUT',
        headers: {
          ...headers,
          'Content-Type': 'application/vnd.oci.image.manifest.v1+json',
        },
        body: JSON.stringify({ schemaVersion: 2, layers: [] }),
      },
      { MAX_MANIFEST_BYTES: '3' },
    );
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      errors: [{ code: 'MANIFEST_INVALID' }],
    });
  });

  it('caps chunked manifest bodies without a Content-Length while streaming', async () => {
    const credential = await seedDockerCredential('manifest-route-chunked-too-large', {
      scopes: [
        { action: 'pull', target: 'team/manifest-chunked' },
        { action: 'push', target: 'team/manifest-chunked' },
      ],
    });
    const headers = await dockerBearerHeader(credential, [
      'repository:team/manifest-chunked:pull,push',
    ]);
    let cancelled = false;
    // An endless body: buffering it in full before the size check would hang.
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = await fetchDocker(
      '/v2/team/manifest-chunked/manifests/latest',
      {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
        body,
      },
      { MAX_MANIFEST_BYTES: '4096' },
    );
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      errors: [{ code: 'MANIFEST_INVALID' }],
    });
    expect(cancelled).toBe(true);
  });

  it('rejects manifest lists that reference missing child manifests', async () => {
    const credential = await seedDockerCredential('manifest-route-missing-child', {
      scopes: [
        { action: 'pull', target: 'team/index' },
        { action: 'push', target: 'team/index' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/index:pull,push']);
    const response = await fetchDocker('/v2/team/index/manifests/latest', {
      method: 'PUT',
      headers: {
        ...headers,
        'Content-Type': 'application/vnd.oci.image.index.v1+json',
      },
      body: JSON.stringify({
        schemaVersion: 2,
        manifests: [
          {
            mediaType: 'application/vnd.oci.image.manifest.v1+json',
            digest: `sha256:${'c'.repeat(64)}`,
            size: 100,
            platform: { os: 'linux', architecture: 'amd64' },
          },
        ],
      }),
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      errors: [{ code: 'MANIFEST_BLOB_UNKNOWN' }],
    });
  });

  it('allows indexes to reference a child manifest after the same digest is re-pushed', async () => {
    const credential = await seedDockerCredential('manifest-route-repush-child', {
      scopes: [
        { action: 'pull', target: 'team/repush-index' },
        { action: 'push', target: 'team/repush-index' },
      ],
    });
    const headers = await dockerBearerHeader(credential, [
      'repository:team/repush-index:pull,push',
    ]);
    const config = await seedBlob('team/repush-index', 'repush config');
    const layer = await seedBlob('team/repush-index', 'repush layer');
    const childBytes = new TextEncoder().encode(JSON.stringify(imageManifest(config, layer)));
    const childDigest = await digestForBytes(childBytes);
    await fetchDocker(`/v2/team/repush-index/manifests/${childDigest}`, {
      method: 'PUT',
      headers: {
        ...headers,
        'Content-Type': 'application/vnd.oci.image.manifest.v1+json',
      },
      body: childBytes,
    });
    await testEnv.DB.prepare(
      'UPDATE docker_manifests SET deleted_at = unixepoch() WHERE repository_name = ? AND digest = ?',
    )
      .bind('team/repush-index', childDigest)
      .run();
    await fetchDocker(`/v2/team/repush-index/manifests/${childDigest}`, {
      method: 'PUT',
      headers: {
        ...headers,
        'Content-Type': 'application/vnd.oci.image.manifest.v1+json',
      },
      body: childBytes,
    });

    const response = await fetchDocker('/v2/team/repush-index/manifests/latest', {
      method: 'PUT',
      headers: {
        ...headers,
        'Content-Type': 'application/vnd.oci.image.index.v1+json',
      },
      body: JSON.stringify(indexManifest(childDigest, childBytes.byteLength)),
    });
    expect(response.status).toBe(201);
  });

  it('uses Accept negotiation for manifest pulls', async () => {
    const credential = await seedDockerCredential('manifest-route-accept', {
      scopes: [
        { action: 'pull', target: 'team/accept' },
        { action: 'push', target: 'team/accept' },
      ],
    });
    const config = await seedBlob('team/accept', 'accept config');
    const layer = await seedBlob('team/accept', 'accept layer');
    const headers = await dockerBearerHeader(credential, ['repository:team/accept:pull,push']);
    await fetchDocker('/v2/team/accept/manifests/latest', {
      method: 'PUT',
      headers: {
        ...headers,
        'Content-Type': 'application/vnd.oci.image.manifest.v1+json',
      },
      body: JSON.stringify(imageManifest(config, layer)),
    });

    const unsupported = await fetchDocker('/v2/team/accept/manifests/latest', {
      headers: { ...headers, Accept: 'application/vnd.docker.distribution.manifest.v1+json' },
    });
    expect(unsupported.status).toBe(404);
    await expect(unsupported.json()).resolves.toMatchObject({
      errors: [{ code: 'MANIFEST_UNKNOWN' }],
    });
  });

  it('serves digest references regardless of Accept', async () => {
    const credential = await seedDockerCredential('manifest-route-digest-accept', {
      scopes: [
        { action: 'pull', target: 'team/digest-accept' },
        { action: 'push', target: 'team/digest-accept' },
      ],
    });
    const config = await seedBlob('team/digest-accept', 'digest accept config');
    const layer = await seedBlob('team/digest-accept', 'digest accept layer');
    const headers = await dockerBearerHeader(credential, [
      'repository:team/digest-accept:pull,push',
    ]);
    const put = await fetchDocker('/v2/team/digest-accept/manifests/latest', {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
      body: JSON.stringify(imageManifest(config, layer)),
    });
    const digest = put.headers.get('Docker-Content-Digest') ?? '';
    const response = await fetchDocker(`/v2/team/digest-accept/manifests/${digest}`, {
      headers: { ...headers, Accept: 'application/vnd.docker.distribution.manifest.v1+json' },
    });
    expect(response.status).toBe(200);
  });

  it('accepts foreign layers by URL without a local blob and keeps the exact bytes', async () => {
    const credential = await seedDockerCredential('manifest-route-foreign', {
      scopes: [
        { action: 'pull', target: 'team/foreign' },
        { action: 'push', target: 'team/foreign' },
      ],
    });
    const config = await seedBlob('team/foreign', 'foreign config');
    const headers = await dockerBearerHeader(credential, ['repository:team/foreign:pull,push']);
    const foreignDigest = `sha256:${'d'.repeat(64)}`;
    const dockerManifest = {
      schemaVersion: 2,
      mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
      config: {
        mediaType: 'application/vnd.docker.container.image.v1+json',
        digest: config,
        size: 15,
      },
      layers: [
        {
          mediaType: 'application/vnd.docker.image.rootfs.foreign.diff.tar.gzip',
          digest: foreignDigest,
          size: 100,
          urls: ['https://example.com/layer.tar.gz'],
        },
      ],
    };
    const bytes = new TextEncoder().encode(JSON.stringify(dockerManifest));
    const put = await fetchDocker('/v2/team/foreign/manifests/docker', {
      method: 'PUT',
      headers: {
        ...headers,
        'Content-Type': 'application/vnd.docker.distribution.manifest.v2+json',
      },
      body: bytes,
    });
    const get = await fetchDocker('/v2/team/foreign/manifests/docker', { headers });
    const ociManifest = {
      ...imageManifest(config, foreignDigest),
      layers: [
        {
          mediaType: 'application/vnd.oci.image.layer.nondistributable.v1.tar+gzip',
          digest: foreignDigest,
          size: 100,
          urls: ['https://example.com/oci-layer.tar.gz'],
        },
      ],
    };
    const ociPut = await fetchDocker('/v2/team/foreign/manifests/oci', {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
      body: JSON.stringify(ociManifest),
    });

    expect(put.status).toBe(201);
    expect(get.status).toBe(200);
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(bytes);
    expect(ociPut.status).toBe(201);
    await expect(
      testEnv.DB.prepare(
        "SELECT COUNT(*) AS count FROM docker_manifest_descriptors WHERE repository_name = 'team/foreign' AND target_digest = ? AND target_kind = 'blob'",
      )
        .bind(foreignDigest)
        .first(),
    ).resolves.toEqual({ count: 2 });
  });

  it('rejects foreign layers without URLs and ordinary layers that are not uploaded', async () => {
    const credential = await seedDockerCredential('manifest-route-foreign-invalid', {
      scopes: [
        { action: 'pull', target: 'team/foreign-bad' },
        { action: 'push', target: 'team/foreign-bad' },
      ],
    });
    const config = await seedBlob('team/foreign-bad', 'foreign bad config');
    const headers = await dockerBearerHeader(credential, ['repository:team/foreign-bad:pull,push']);
    const missing = `sha256:${'e'.repeat(64)}`;
    const push = (layer: ManifestLayerInput) =>
      fetchDocker('/v2/team/foreign-bad/manifests/latest', {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
        body: JSON.stringify({ ...imageManifest(config, missing), layers: [layer] }),
      });
    const noUrls = await push({
      mediaType: 'application/vnd.oci.image.layer.nondistributable.v1.tar',
      digest: missing,
      size: 1,
    });
    const ordinary = await push({
      mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip',
      digest: missing,
      size: 1,
      urls: ['https://example.com/layer'],
    });

    // `urls` is optional for non-distributable layers: without it the blob must exist locally.
    expect(noUrls.status).toBe(400);
    await expect(noUrls.json()).resolves.toMatchObject({
      errors: [{ code: 'MANIFEST_BLOB_UNKNOWN' }],
    });
    expect(ordinary.status).toBe(400);
    await expect(ordinary.json()).resolves.toMatchObject({
      errors: [{ code: 'MANIFEST_BLOB_UNKNOWN' }],
    });
  });

  it('stores a bounded projection and flags oversized annotations for R2', async () => {
    const credential = await seedDockerCredential('manifest-route-projection', {
      scopes: [
        { action: 'pull', target: 'team/projection' },
        { action: 'push', target: 'team/projection' },
      ],
    });
    const config = await seedBlob('team/projection', 'projection config');
    const layer = await seedBlob('team/projection', 'projection layer');
    const headers = await dockerBearerHeader(credential, ['repository:team/projection:pull,push']);
    const small = { ...imageManifest(config, layer), annotations: { a: 'b' } };
    const big = { ...imageManifest(config, layer), annotations: { big: 'x'.repeat(700 * 1024) } };
    const push = (tag: string, body: unknown) =>
      fetchDocker(`/v2/team/projection/manifests/${tag}`, {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
        body: JSON.stringify(body),
      });
    const smallPut = await push('small', small);
    const bigPut = await push('big', big);
    const smallRow = await readProjectionRow(smallPut);
    const bigRow = await readProjectionRow(bigPut);

    expect(smallPut.status).toBe(201);
    expect(bigPut.status).toBe(201);
    expect(parseJson(smallRow.manifest_json)).toEqual({
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: { mediaType: 'application/vnd.oci.image.config.v1+json' },
      annotations: { a: 'b' },
    });
    expect(bigRow.manifest_json.length).toBeLessThan(1024);
    expect(parseJson(bigRow.manifest_json)).toMatchObject({ annotationsInR2: true });
    await expect(runDocker(testEnv, loadManifestAnnotations(smallRow))).resolves.toEqual({
      a: 'b',
    });
    await expect(runDocker(testEnv, loadManifestAnnotations(bigRow))).resolves.toEqual(
      big.annotations,
    );
  });

  it('matches Accept media ranges with wildcards and q values on tag pulls', async () => {
    const credential = await seedDockerCredential('manifest-route-accept-ranges', {
      scopes: [
        { action: 'pull', target: 'team/accept-ranges' },
        { action: 'push', target: 'team/accept-ranges' },
      ],
    });
    const config = await seedBlob('team/accept-ranges', 'accept ranges config');
    const layer = await seedBlob('team/accept-ranges', 'accept ranges layer');
    const headers = await dockerBearerHeader(credential, [
      'repository:team/accept-ranges:pull,push',
    ]);
    await fetchDocker('/v2/team/accept-ranges/manifests/latest', {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
      body: JSON.stringify(imageManifest(config, layer)),
    });
    const status = async (accept: string) =>
      (
        await fetchDocker('/v2/team/accept-ranges/manifests/latest', {
          headers: { ...headers, Accept: accept },
        })
      ).status;
    await expect(status('application/*')).resolves.toBe(200);
    await expect(
      status('text/html, Application/VND.OCI.Image.Manifest.V1+JSON;q=0.5'),
    ).resolves.toBe(200);
    await expect(status('text/*')).resolves.toBe(404);
    await expect(status('application/vnd.oci.image.manifest.v1+json;q=0')).resolves.toBe(404);
  });

  it('rejects manifests whose mediaType field disagrees with Content-Type', async () => {
    const credential = await seedDockerCredential('manifest-route-media-type', {
      scopes: [
        { action: 'pull', target: 'team/media-type' },
        { action: 'push', target: 'team/media-type' },
      ],
    });
    const config = await seedBlob('team/media-type', 'media type config');
    const layer = await seedBlob('team/media-type', 'media type layer');
    const headers = await dockerBearerHeader(credential, ['repository:team/media-type:pull,push']);
    const put = await fetchDocker('/v2/team/media-type/manifests/latest', {
      method: 'PUT',
      headers: {
        ...headers,
        'Content-Type': 'application/vnd.docker.distribution.manifest.v2+json',
      },
      body: JSON.stringify(imageManifest(config, layer)),
    });
    expect(put.status).toBe(400);
    await expect(put.json()).resolves.toMatchObject({ errors: [{ code: 'MANIFEST_INVALID' }] });
  });

  it('returns OCI-Subject when a pushed manifest declares a subject', async () => {
    const credential = await seedDockerCredential('manifest-route-subject', {
      scopes: [
        { action: 'pull', target: 'team/subject' },
        { action: 'push', target: 'team/subject' },
      ],
    });
    const config = await seedBlob('team/subject', 'subject config');
    const layer = await seedBlob('team/subject', 'subject layer');
    const headers = await dockerBearerHeader(credential, ['repository:team/subject:pull,push']);
    const subject = `sha256:${'f'.repeat(64)}`;
    const body = {
      ...imageManifest(config, layer),
      subject: {
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        digest: subject,
        size: 10,
      },
    };
    const put = await fetchDocker('/v2/team/subject/manifests/sig', {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
      body: JSON.stringify(body),
    });
    expect(put.status).toBe(201);
    expect(put.headers.get('OCI-Subject')).toBe(subject);
  });

  it('points several tags at a manifest pushed by digest and confirms them in OCI-Tag', async () => {
    const credential = await seedDockerCredential('manifest-multi-tag-pusher', {
      scopes: [
        { action: 'pull', target: 'team/multi' },
        { action: 'push', target: 'team/multi' },
      ],
    });
    const config = await seedBlob('team/multi', 'multi-tag config');
    const layer = await seedBlob('team/multi', 'multi-tag layer');
    const bodyBytes = new TextEncoder().encode(JSON.stringify(imageManifest(config, layer)));
    const digest = await digestForBytes(bodyBytes);
    const headers = await dockerBearerHeader(credential, ['repository:team/multi:pull,push']);
    const put = await fetchDocker(
      `/v2/team/multi/manifests/${digest}?tag=1.2.3&tag=1.2&tag=latest&tag=1.2`,
      {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
        body: bodyBytes,
      },
    );
    expect(put.status).toBe(201);
    expect(put.headers.get('OCI-Tag')).toBe('1.2.3, 1.2, latest');
    const pulledResponses = await Promise.all(
      ['1.2.3', '1.2', 'latest'].map((tag) =>
        fetchDocker(`/v2/team/multi/manifests/${tag}`, {
          method: 'HEAD',
          headers,
        }),
      ),
    );
    for (const pulled of pulledResponses) {
      expect(pulled.headers.get('Docker-Content-Digest')).toBe(digest);
    }

    await expect(
      testEnv.DB.prepare(
        "SELECT COUNT(*) AS count FROM audit_logs WHERE event_type = 'docker.tag.create' AND artifact_name = 'team/multi'",
      ).first<{ count: number }>(),
    ).resolves.toEqual({ count: 3 });
  });

  it('publishes 50 tags and audits their previous digests in the D1 Free query budget', async () => {
    const repository = 'team/multi-limit';
    const credential = await seedDockerCredential('manifest-multi-limit', {
      scopes: [
        { action: 'pull', target: repository },
        { action: 'push', target: repository },
      ],
    });
    const headers = await dockerBearerHeader(credential, [`repository:${repository}:pull,push`]);
    const config = await seedBlob(repository, 'multi-limit config');
    const layer = await seedBlob(repository, 'multi-limit layer');
    const tags = Array.from({ length: 50 }, (_, index) => `version-${index}`);
    const pushRevision = async (revision: string, previousDigest: string | null) => {
      const body = new TextEncoder().encode(
        JSON.stringify({ ...imageManifest(config, layer), annotations: { revision } }),
      );
      const digest = await digestForBytes(body);
      const query = new URLSearchParams(tags.map((tag) => ['tag', tag]));
      const counted = countD1Statements(testEnv);
      const put = await fetchDocker(
        `/v2/${repository}/manifests/${digest}?${query.toString()}`,
        {
          method: 'PUT',
          headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
          body,
        },
        counted.env,
      );
      expect(put.status).toBe(201);
      expect(put.headers.get('OCI-Tag')).toBe(tags.join(', '));
      expect(counted.statements()).toBeLessThanOrEqual(50);
      const result = await testEnv.DB.prepare(`
        SELECT artifact_reference, json_extract(payload_json, '$.previousDigest') AS previous_digest
        FROM audit_logs WHERE artifact_name = ? AND event_type = ?
        ORDER BY artifact_reference
      `)
        .bind(repository, previousDigest === null ? 'docker.tag.create' : 'docker.tag.update')
        .all();
      expect(result.results).toEqual(
        tags.toSorted().map((tag) => ({
          artifact_reference: tag,
          previous_digest: previousDigest,
        })),
      );
      return digest;
    };
    const firstDigest = await pushRevision('first', null);
    await pushRevision('second', firstDigest);
  });

  it('rejects invalid tags pushed alongside a digest without storing anything', async () => {
    const credential = await seedDockerCredential('manifest-bad-tag-pusher', {
      scopes: [
        { action: 'pull', target: 'team/badtag' },
        { action: 'push', target: 'team/badtag' },
      ],
    });
    const config = await seedBlob('team/badtag', 'bad-tag config');
    const layer = await seedBlob('team/badtag', 'bad-tag layer');
    const bodyBytes = new TextEncoder().encode(JSON.stringify(imageManifest(config, layer)));
    const digest = await digestForBytes(bodyBytes);
    const headers = await dockerBearerHeader(credential, ['repository:team/badtag:pull,push']);
    const put = await fetchDocker(
      `/v2/team/badtag/manifests/${digest}?tag=ok&tag=${encodeURIComponent('not ok')}`,
      {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
        body: bodyBytes,
      },
    );
    expect(put.status).toBe(400);
    await expect(put.json()).resolves.toMatchObject({ errors: [{ code: 'TAG_INVALID' }] });
    const pulled = await fetchDocker('/v2/team/badtag/manifests/ok', { method: 'HEAD', headers });
    expect(pulled.status).toBe(404);
  });
});

describe('Docker manifest validation and negotiation', () => {
  beforeAll(applyDockerTestMigrations);

  it('rejects manifests that miss required fields or carry bad sizes with 400 MANIFEST_INVALID', async () => {
    const headers = await manifestPusher('invalid');
    const config = await seedBlob('team/invalid', 'invalid config');
    const layer = await seedBlob('team/invalid', 'invalid layer');
    const push = (body: unknown) =>
      fetchDocker('/v2/team/invalid/manifests/latest', {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
        body: JSON.stringify(body),
      });
    const good = imageManifest(config, layer);
    const bodies = [
      { schemaVersion: 2 },
      { ...good, config: { ...good.config, size: -1 } },
      { ...good, layers: [{ ...good.layers[0], size: 1.5 }] },
      { ...good, layers: [{ digest: layer, size: 1 }] },
      { schemaVersion: 2, config: good.config },
    ];
    const invalidResponses = await Promise.all(
      bodies.map(async (body) => {
        const response = await push(body);
        return { status: response.status, json: await response.json() };
      }),
    );
    for (const response of invalidResponses) {
      expect(response.status).toBe(400);
      expect(response.json).toMatchObject({
        errors: [{ code: 'MANIFEST_INVALID' }],
      });
    }

    expect((await push(good)).status).toBe(201);
  });

  it('accepts a non-distributable layer without urls when its blob exists locally', async () => {
    const headers = await manifestPusher('nondist');
    const config = await seedBlob('team/nondist', 'nondist config');
    const layer = await seedBlob('team/nondist', 'nondist layer');
    const body = {
      ...imageManifest(config, layer),
      layers: [
        {
          mediaType: 'application/vnd.oci.image.layer.nondistributable.v1.tar+gzip',
          digest: layer,
          size: 14,
        },
      ],
    };
    const response = await fetchDocker('/v2/team/nondist/manifests/latest', {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(201);
  });

  it('answers a retryable 503 when cleanup retired the object before its publication', async () => {
    const headers = await manifestPusher('retired');
    const config = await seedBlob('team/retired', 'retired config');
    const layer = await seedBlob('team/retired', 'retired layer');
    const body = JSON.stringify(imageManifest(config, layer));
    // The scheduled cleanup claims the push's object between its put and its batch.
    const racing = beforeD1Statement(
      testEnv,
      (query) => query.includes('INSERT INTO docker_object_publication_guards'),
      async () => {
        await testEnv.DB.prepare(
          "UPDATE docker_object_deletions SET claimed_at = 1 WHERE object_key LIKE 'docker/manifests/team/retired/%'",
        ).run();
      },
    );
    const put = (overrides: Partial<Env>) =>
      fetchDocker(
        '/v2/team/retired/manifests/latest',
        {
          method: 'PUT',
          headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
          body,
        },
        overrides,
      );
    const refused = await put({ DB: racing.DB });
    expect(refused.status).toBe(503);
    expect(refused.headers.get('Retry-After')).toBe('1');
    await expect(refused.json()).resolves.toMatchObject({ errors: [{ code: 'UNAVAILABLE' }] });
    // The client's retry writes a new object and succeeds.
    await expect(put({}).then((response) => response.status)).resolves.toBe(201);
  });

  it('lets the most specific Accept range decide, so a q=0 exclusion beats a wildcard', async () => {
    const headers = await manifestPusher('accept');
    const config = await seedBlob('team/accept', 'accept config');
    const layer = await seedBlob('team/accept', 'accept layer');
    await fetchDocker('/v2/team/accept/manifests/latest', {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
      body: JSON.stringify(imageManifest(config, layer)),
    });
    const get = (accept: string) =>
      fetchDocker('/v2/team/accept/manifests/latest', { headers: { ...headers, Accept: accept } });
    const excluded = await get('application/vnd.oci.image.manifest.v1+json;q=0, */*;q=1');
    const excludedByType = await get(
      'application/vnd.oci.image.manifest.v1+json;q=0, application/*;q=1',
    );
    const wildcardOnly = await get('*/*;q=1');
    const exact = await get('application/vnd.oci.image.manifest.v1+json;q=0.5, */*;q=0');
    const none = await get('application/vnd.docker.distribution.manifest.v2+json');

    expect(excluded.status).toBe(404);
    expect(excludedByType.status).toBe(404);
    expect(wildcardOnly.status).toBe(200);
    expect(exact.status).toBe(200);
    expect(none.status).toBe(404);
  });
});

function imageManifest(configDigest: string, layerDigest: string) {
  return {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: {
      mediaType: 'application/vnd.oci.image.config.v1+json',
      digest: configDigest,
      size: 15,
    },
    layers: [
      { mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: layerDigest, size: 14 },
    ],
  };
}

function indexManifest(childDigest: string, childSize: number) {
  return {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [
      {
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        digest: childDigest,
        size: childSize,
        platform: { os: 'linux', architecture: 'amd64' },
      },
    ],
  };
}

async function seedBlob(repository: string, value: string): Promise<string> {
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

async function seedRepository(name: string) {
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
  )
    .bind(name, name)
    .run();
}

async function manifestPusher(name: string) {
  const credential = await seedDockerCredential(`manifest-${name}`, {
    scopes: [
      { action: 'pull', target: `team/${name}` },
      { action: 'push', target: `team/${name}` },
    ],
  });
  return dockerBearerHeader(credential, [`repository:team/${name}:pull,push`]);
}

async function readProjectionRow(response: Response) {
  const row = await testEnv.DB.prepare(
    'SELECT manifest_json, r2_key FROM docker_manifests WHERE repository_name = ? AND digest = ?',
  )
    .bind('team/projection', response.headers.get('Docker-Content-Digest'))
    .first<{ manifest_json: string; r2_key: string }>();
  if (row === null) {
    throw new Error('expected stored manifest row');
  }

  return row;
}

async function pushAttempts(repository: string) {
  return testEnv.DB.prepare(
    'SELECT credential_id, reference, status, error_code, error_message, manifest_digest, finished_at FROM docker_push_attempts WHERE repository_name = ?',
  )
    .bind(repository)
    .all<PushAttemptRow>();
}

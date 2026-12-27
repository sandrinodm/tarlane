import { beforeAll, describe, expect, it } from 'vitest';

import {
  applyDockerTestMigrations,
  dockerBearerHeader,
  fetchDocker,
  removeRepositoryGrant,
  seedDockerCredential,
  seedRepositoryGrant,
  testEnv,
} from '../test/docker-auth.ts';

/**
 * Scopes that would allow every action on a repository.
 */
const fullScopes = (target: string) =>
  (['pull', 'push', 'delete'] as const).map((action) => ({ action, target }));

/**
 * Seeds a repository with one tagged manifest and returns its digest.
 */
async function seedManifest(repository: string): Promise<string> {
  const digest = `sha256:${crypto.randomUUID().replaceAll('-', '').padEnd(64, '0').slice(0, 64)}`;
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
  )
    .bind(repository, repository)
    .run();
  await testEnv.DB.prepare(
    `INSERT INTO docker_manifests (repository_name, digest, media_type, size, manifest_json, r2_key)
     VALUES (?, ?, 'application/vnd.oci.image.manifest.v1+json', 2, '{}', ?)`,
  )
    .bind(repository, digest, `docker/manifests/${repository}/${digest}.json`)
    .run();
  await testEnv.DB.prepare(
    'INSERT INTO docker_tags (repository_name, tag, manifest_digest) VALUES (?, ?, ?)',
  )
    .bind(repository, 'latest', digest)
    .run();
  return digest;
}

describe('member repository grant enforcement', () => {
  beforeAll(applyDockerTestMigrations);

  it('lets a member with a repository grant push and delete', async () => {
    const credential = await seedDockerCredential('grant-allowed', {
      ownerRole: 'member',
      scopes: fullScopes('grants/allowed'),
    });
    await seedRepositoryGrant(credential.ownerUserId, { repository: 'grants/allowed' });
    await seedManifest('grants/allowed');
    const headers = await dockerBearerHeader(credential, [
      'repository:grants/allowed:pull,push,delete',
    ]);
    const start = await fetchDocker('/v2/grants/allowed/blobs/uploads/', {
      method: 'POST',
      headers,
    });
    expect(start.status).toBe(202);

    const removed = await fetchDocker(
      '/v2/grants/allowed/manifests/latest',
      { method: 'DELETE', headers },
      { DOCKER_ENABLE_DELETE: 'true' },
    );
    expect(removed.status).toBe(202);
  });

  it('denies push and delete without a grant but still allows pull', async () => {
    const credential = await seedDockerCredential('grant-missing', {
      ownerRole: 'member',
      scopes: fullScopes('grants/missing'),
    });
    await seedManifest('grants/missing');
    const headers = await dockerBearerHeader(credential, [
      'repository:grants/missing:pull,push,delete',
    ]);
    const upload = await fetchDocker('/v2/grants/missing/blobs/uploads/', {
      method: 'POST',
      headers,
    });
    expect(upload.status).toBe(403);
    await expect(upload.json()).resolves.toMatchObject({
      errors: [
        {
          code: 'DENIED',
          message: expect.stringContaining('does not have push access to grants/missing'),
        },
      ],
    });

    const put = await fetchDocker('/v2/grants/missing/manifests/v1', {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
      body: '{}',
    });
    expect(put.status).toBe(403);

    const del = await fetchDocker(
      '/v2/grants/missing/manifests/latest',
      { method: 'DELETE', headers },
      { DOCKER_ENABLE_DELETE: 'true' },
    );
    expect(del.status).toBe(403);

    const pull = await fetchDocker('/v2/grants/missing/manifests/latest', { headers });
    // Authorization passes; the seeded manifest has no stored body, so it is not found.
    expect(pull.status).toBe(404);
  });

  it('lets a namespace grant create new repositories only inside that namespace', async () => {
    const credential = await seedDockerCredential('grant-namespace', {
      ownerRole: 'member',
      scopes: [...fullScopes('grantns/*'), ...fullScopes('other/*')],
    });
    await seedRepositoryGrant(credential.ownerUserId, { namespace: 'grantns' });
    const headers = await dockerBearerHeader(credential, [
      'repository:grantns/new/deep:pull,push',
      'repository:other/new:pull,push',
    ]);
    const inside = await fetchDocker('/v2/grantns/new/deep/blobs/uploads/', {
      method: 'POST',
      headers,
    });
    expect(inside.status).toBe(202);
    const outside = await fetchDocker('/v2/other/new/blobs/uploads/', { method: 'POST', headers });
    expect(outside.status).toBe(403);
  });

  it('applies grant removal on the next request with an existing token', async () => {
    const credential = await seedDockerCredential('grant-revoked', {
      ownerRole: 'member',
      scopes: fullScopes('grants/revoked'),
    });
    const grantId = await seedRepositoryGrant(credential.ownerUserId, {
      repository: 'grants/revoked',
    });
    const headers = await dockerBearerHeader(credential, ['repository:grants/revoked:pull,push']);
    expect(
      (await fetchDocker('/v2/grants/revoked/blobs/uploads/', { method: 'POST', headers })).status,
    ).toBe(202);
    await removeRepositoryGrant(grantId);
    expect(
      (await fetchDocker('/v2/grants/revoked/blobs/uploads/', { method: 'POST', headers })).status,
    ).toBe(403);
  });

  it('leaves administrator-owned credentials unrestricted', async () => {
    const credential = await seedDockerCredential('grant-admin', {
      ownerRole: 'admin',
      scopes: fullScopes('grants/admin'),
    });
    const headers = await dockerBearerHeader(credential, ['repository:grants/admin:pull,push']);
    const start = await fetchDocker('/v2/grants/admin/blobs/uploads/', { method: 'POST', headers });
    expect(start.status).toBe(202);
  });

  it('requires a grant on the mount target only', async () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    const credential = await seedDockerCredential('grant-mount', {
      ownerRole: 'member',
      scopes: [
        ...fullScopes('grants/mount-target'),
        { action: 'pull', target: 'grants/mount-source' },
      ],
    });
    const scopes = [
      'repository:grants/mount-target:pull,push',
      'repository:grants/mount-source:pull',
    ];
    const query = `?mount=${digest}&from=grants/mount-source`;
    const denied = await fetchDocker(`/v2/grants/mount-target/blobs/uploads/${query}`, {
      method: 'POST',
      headers: await dockerBearerHeader(credential, scopes),
    });
    expect(denied.status).toBe(403);

    await seedRepositoryGrant(credential.ownerUserId, { repository: 'grants/mount-target' });
    const allowed = await fetchDocker(`/v2/grants/mount-target/blobs/uploads/${query}`, {
      method: 'POST',
      headers: await dockerBearerHeader(credential, scopes),
    });
    // No grant on the source is needed; the mount falls back to a normal upload.
    expect(allowed.status).toBe(202);
  });

  it('denies ungranted upload status, chunk, completion, and cancel requests', async () => {
    const credential = await seedDockerCredential('grant-upload-ops', {
      ownerRole: 'member',
      scopes: fullScopes('grants/ops'),
    });
    const headers = await dockerBearerHeader(credential, [
      'repository:grants/ops:pull,push,delete',
    ]);
    const upload = '/v2/grants/ops/blobs/uploads/00000000-0000-4000-8000-000000000000';
    const digest = `sha256:${'b'.repeat(64)}`;

    expect((await fetchDocker(upload, { method: 'GET', headers })).status).toBe(403);
    expect((await fetchDocker(upload, { method: 'PATCH', headers, body: 'data' })).status).toBe(
      403,
    );
    expect(
      (await fetchDocker(`${upload}?digest=${digest}`, { method: 'PUT', headers })).status,
    ).toBe(403);
    expect((await fetchDocker(upload, { method: 'DELETE', headers })).status).toBe(403);
  });

  it('denies a monolithic upload and blob delete without a grant', async () => {
    const credential = await seedDockerCredential('grant-monolithic', {
      ownerRole: 'member',
      scopes: fullScopes('grants/mono'),
    });
    const headers = await dockerBearerHeader(credential, [
      'repository:grants/mono:pull,push,delete',
    ]);
    const digest = `sha256:${'c'.repeat(64)}`;
    const monolithic = await fetchDocker(`/v2/grants/mono/blobs/uploads/?digest=${digest}`, {
      method: 'POST',
      headers,
      body: 'data',
    });
    expect(monolithic.status).toBe(403);
    const removed = await fetchDocker(
      `/v2/grants/mono/blobs/${digest}`,
      { method: 'DELETE', headers },
      { DOCKER_ENABLE_DELETE: 'true' },
    );
    expect(removed.status).toBe(403);
  });

  it('does not let a namespace grant cover a same-named repository or a prefix', async () => {
    const credential = await seedDockerCredential('grant-prefix', {
      ownerRole: 'member',
      scopes: [
        ...fullScopes('grantpfx'),
        ...fullScopes('grantpfxx/*'),
        ...fullScopes('grantpfx/*'),
      ],
    });
    await seedRepositoryGrant(credential.ownerUserId, { namespace: 'grantpfx' });
    const headers = await dockerBearerHeader(credential, [
      'repository:grantpfx:pull,push',
      'repository:grantpfxx/a:pull,push',
      'repository:grantpfx/a:pull,push',
    ]);
    expect(
      (await fetchDocker('/v2/grantpfx/blobs/uploads/', { method: 'POST', headers })).status,
    ).toBe(403);
    expect(
      (await fetchDocker('/v2/grantpfxx/a/blobs/uploads/', { method: 'POST', headers })).status,
    ).toBe(403);
    expect(
      (await fetchDocker('/v2/grantpfx/a/blobs/uploads/', { method: 'POST', headers })).status,
    ).toBe(202);
  });

  it('denies push to an ownerless temporary credential', async () => {
    const credential = await seedDockerCredential('grant-ownerless', {
      kind: 'temporary',
      ownerRole: null,
      scopes: fullScopes('*'),
    });
    const headers = await dockerBearerHeader(credential, ['repository:grants/ownerless:pull,push']);
    expect(
      (await fetchDocker('/v2/grants/ownerless/blobs/uploads/', { method: 'POST', headers }))
        .status,
    ).toBe(403);
  });

  it('removes push on the next request when an admin owner is demoted', async () => {
    const credential = await seedDockerCredential('grant-demoted', {
      ownerRole: 'admin',
      scopes: fullScopes('grants/demoted'),
    });
    const headers = await dockerBearerHeader(credential, ['repository:grants/demoted:pull,push']);
    expect(
      (await fetchDocker('/v2/grants/demoted/blobs/uploads/', { method: 'POST', headers })).status,
    ).toBe(202);
    await testEnv.DB.prepare("UPDATE users SET role = 'member' WHERE id = ?")
      .bind(credential.ownerUserId)
      .run();
    expect(
      (await fetchDocker('/v2/grants/demoted/blobs/uploads/', { method: 'POST', headers })).status,
    ).toBe(403);
  });
});

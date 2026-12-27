import { beforeAll, describe, expect, it } from 'vitest';

import {
  applyDockerTestMigrations,
  dockerBearerHeader,
  fetchDocker,
  seedDockerCredential,
  seedRepositoryGrant,
  testEnv,
} from '../test/docker-auth.ts';

/**
 * Scope grants for a credential allowed to pull, push and delete a repository.
 */
function fullScopes(repository: string) {
  return (['pull', 'push', 'delete'] as const).map((action) => ({ action, target: repository }));
}

describe('insufficient scope challenges', () => {
  beforeAll(applyDockerTestMigrations);

  it('challenges with insufficient_scope when the credential can obtain the scope', async () => {
    const credential = await seedDockerCredential('challenge-delete', {
      scopes: fullScopes('team/challenge'),
    });
    const narrow = await dockerBearerHeader(credential, ['repository:team/challenge:pull,push']);
    const denied = await fetchDocker(
      '/v2/team/challenge/manifests/latest',
      { method: 'DELETE', headers: narrow },
      { DOCKER_ENABLE_DELETE: 'true' },
    );
    expect(denied.status).toBe(401);
    const challenge = denied.headers.get('WWW-Authenticate') ?? '';
    expect(challenge).toContain('scope="repository:team/challenge:delete"');
    expect(challenge).toContain('error="insufficient_scope"');
    await expect(denied.json()).resolves.toMatchObject({ errors: [{ code: 'UNAUTHORIZED' }] });

    const upgraded = await dockerBearerHeader(credential, ['repository:team/challenge:delete']);
    const removed = await fetchDocker(
      '/v2/team/challenge/manifests/latest',
      { method: 'DELETE', headers: upgraded },
      { DOCKER_ENABLE_DELETE: 'true' },
    );
    expect(removed.status).toBe(404);
  });

  it('keeps 403 when the credential can never hold the scope', async () => {
    const credential = await seedDockerCredential('challenge-nodelete', {
      scopes: [
        { action: 'pull', target: 'team/nodelete' },
        { action: 'push', target: 'team/nodelete' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/nodelete:pull,push']);
    const response = await fetchDocker(
      '/v2/team/nodelete/manifests/latest',
      { method: 'DELETE', headers },
      { DOCKER_ENABLE_DELETE: 'true' },
    );
    expect(response.status).toBe(403);
    expect(response.headers.get('WWW-Authenticate')).toBeNull();
  });

  it('challenges a pull-only token that tries to push when the credential may push', async () => {
    const pusher = await seedDockerCredential('challenge-push', {
      scopes: fullScopes('team/pushy'),
    });
    const pullOnly = await dockerBearerHeader(pusher, ['repository:team/pushy:pull']);
    const pushRequest = {
      method: 'PUT',
      headers: { ...pullOnly, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
      body: '{}',
    };
    const response = await fetchDocker('/v2/team/pushy/manifests/v1', pushRequest);
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toContain('error="insufficient_scope"');
    expect(response.headers.get('WWW-Authenticate')).toContain(
      'scope="repository:team/pushy:pull,push"',
    );

    const reader = await seedDockerCredential('challenge-reader', {
      scopes: [{ action: 'pull', target: 'team/readonly' }],
    });
    const readerHeaders = await dockerBearerHeader(reader, ['repository:team/readonly:pull']);
    const denied = await fetchDocker('/v2/team/readonly/manifests/v1', {
      ...pushRequest,
      headers: readerHeaders,
    });
    expect(denied.status).toBe(403);
  });

  it('keeps 403 for a member without a repository grant', async () => {
    const credential = await seedDockerCredential('challenge-member', {
      ownerRole: 'member',
      scopes: fullScopes('team/nogrant'),
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/nogrant:pull']);
    const response = await fetchDocker('/v2/team/nogrant/blobs/uploads/', {
      method: 'POST',
      headers,
    });
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      errors: [{ code: 'DENIED', message: expect.stringContaining('does not have push access') }],
    });
  });

  it('challenges a granted member whose token lacks push', async () => {
    const credential = await seedDockerCredential('challenge-granted', {
      ownerRole: 'member',
      scopes: fullScopes('team/granted'),
    });
    await seedRepositoryGrant(credential.ownerUserId, { repository: 'team/granted' });
    const headers = await dockerBearerHeader(credential, ['repository:team/granted:pull']);
    const response = await fetchDocker('/v2/team/granted/blobs/uploads/', {
      method: 'POST',
      headers,
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toContain('error="insufficient_scope"');
  });
});

describe('cross-repository mount scopes', () => {
  beforeAll(applyDockerTestMigrations);

  const digest = `sha256:${'f'.repeat(64)}`;

  it('lists the source scope in the unauthenticated challenge', async () => {
    const response = await fetchDocker(
      `/v2/team/mdest/blobs/uploads/?mount=${digest}&from=team/msource`,
      {
        method: 'POST',
      },
    );
    expect(response.status).toBe(401);
    const challenge = response.headers.get('WWW-Authenticate') ?? '';
    expect(challenge).toContain('repository:team/mdest:pull,push');
    expect(challenge).toContain('repository:team/msource:pull');
    expect(challenge).not.toContain('error=');
  });

  it('starts a normal upload when the token has no source pull scope', async () => {
    await testEnv.DB.prepare(
      'INSERT OR IGNORE INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
    )
      .bind('team/nsource', 'team/nsource')
      .run();
    // The blob is there to mount, so only the missing pull scope can prevent it.
    const key = 'docker/blobs/mount-nosource';
    await testEnv.BUCKET.put(key, 'private layer');
    await testEnv.DB.batch([
      testEnv.DB.prepare('INSERT INTO docker_blobs (digest, size, r2_key) VALUES (?, 13, ?)').bind(
        digest,
        key,
      ),
      testEnv.DB.prepare(
        'INSERT INTO docker_repository_blobs (repository_name, blob_digest) VALUES (?, ?)',
      ).bind('team/nsource', digest),
    ]);
    const credential = await seedDockerCredential('mount-nosource', {
      scopes: [
        { action: 'pull', target: 'team/ndest' },
        { action: 'push', target: 'team/ndest' },
        { action: 'pull', target: 'team/nsource' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/ndest:pull,push']);
    const response = await fetchDocker(
      `/v2/team/ndest/blobs/uploads/?mount=${digest}&from=team/nsource`,
      {
        method: 'POST',
        headers,
      },
    );
    expect(response.status).toBe(202);
    expect(response.headers.get('Location')).toContain('/v2/team/ndest/blobs/uploads/');
    expect(response.headers.get('Docker-Upload-UUID')).not.toBeNull();
    expect(response.headers.get('Docker-Content-Digest')).toBeNull();
    await expect(linkedRepositories()).resolves.toEqual(['team/nsource']);

    // With the scope the same request mounts it.
    const allowed = await fetchDocker(
      `/v2/team/ndest/blobs/uploads/?mount=${digest}&from=team/nsource`,
      {
        method: 'POST',
        headers: await dockerBearerHeader(credential, [
          'repository:team/ndest:pull,push',
          'repository:team/nsource:pull',
        ]),
      },
    );
    expect(allowed.status).toBe(201);
    await expect(linkedRepositories()).resolves.toEqual(['team/ndest', 'team/nsource']);

    // A blob whose bytes are gone is uploaded again instead of mounted.
    await testEnv.BUCKET.delete(key);
    const missing = await fetchDocker(
      `/v2/team/ndest/blobs/uploads/?mount=${digest}&from=team/ndest`,
      { method: 'POST', headers },
    );
    expect(missing.status).toBe(202);
  });

  /**
   * Repositories that link the mounted blob.
   */
  async function linkedRepositories(): Promise<Array<string>> {
    const rows = await testEnv.DB.prepare(
      'SELECT repository_name FROM docker_repository_blobs WHERE blob_digest = ? ORDER BY 1',
    )
      .bind(digest)
      .all<{ repository_name: string }>();
    return rows.results.map((row) => row.repository_name);
  }
});

describe('anonymous version check', () => {
  beforeAll(applyDockerTestMigrations);

  it('requires a token on /v2/ but accepts an anonymous one', async () => {
    const missing = await fetchDocker('/v2/');
    expect(missing.status).toBe(401);
    expect(missing.headers.get('WWW-Authenticate')).toContain('Bearer realm=');

    const anonymous = await fetchDocker('/v2/', {
      headers: { Authorization: `Bearer anonymous-${crypto.randomUUID()}` },
    });
    expect(anonymous.status).toBe(200);
    const head = await fetchDocker('/v2/', {
      method: 'HEAD',
      headers: { Authorization: `Bearer anonymous-${crypto.randomUUID()}` },
    });
    expect(head.status).toBe(200);

    const malformed = await fetchDocker('/v2/', {
      headers: { Authorization: 'Bearer anonymous-nope' },
    });
    expect(malformed.status).toBe(401);

    const invalid = await fetchDocker('/v2/', { headers: { Authorization: 'Bearer dbr_invalid' } });
    expect(invalid.status).toBe(401);

    const credential = await seedDockerCredential('anonymous-base', {});
    const real = await fetchDocker('/v2/', { headers: await dockerBearerHeader(credential, []) });
    expect(real.status).toBe(200);
  });

  it('does not let an anonymous token reach repository routes', async () => {
    const response = await fetchDocker('/v2/team/api/manifests/latest', {
      headers: { Authorization: `Bearer anonymous-${crypto.randomUUID()}` },
    });
    expect(response.status).toBe(401);
  });
});

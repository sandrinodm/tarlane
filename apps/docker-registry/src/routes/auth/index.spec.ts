import { beforeAll, describe, expect, it, vi } from 'vitest';

import {
  applyDockerTestMigrations,
  fetchDocker,
  seedDockerCredential,
  testEnv,
} from '../../test/docker-auth.ts';

function postTokenForm(fields: Record<string, string>) {
  return fetchDocker('/v2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
}

describe('Docker auth routes', () => {
  beforeAll(applyDockerTestMigrations);

  it('challenges unauthenticated base-route requests when auth is enabled', async () => {
    const response = await fetchDocker('/v2/');
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toBe(
      'Bearer realm="https://docker.example.test/v2/token",service="docker.example.test"',
    );
  });

  it('challenges pull routes with repository pull scope', async () => {
    const response = await fetchDocker('/v2/team/api/manifests/latest');
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toBe(
      'Bearer realm="https://docker.example.test/v2/token",service="docker.example.test",scope="repository:team/api:pull"',
    );
  });

  it('challenges blob upload routes with pull and push scope', async () => {
    const response = await fetchDocker('/v2/team/api/blobs/uploads/', { method: 'POST' });
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toBe(
      'Bearer realm="https://docker.example.test/v2/token",service="docker.example.test",scope="repository:team/api:pull,push"',
    );
  });

  it('challenges cross-repository blob mounts with target and source scopes', async () => {
    const response = await fetchDocker(
      `/v2/team/dest/blobs/uploads/?mount=sha256:${'a'.repeat(64)}&from=team/source`,
      {
        method: 'POST',
      },
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toBe(
      'Bearer realm="https://docker.example.test/v2/token",service="docker.example.test",scope="repository:team/dest:pull,push repository:team/source:pull"',
    );
  });

  it('mints Docker bearer tokens from valid Basic credentials', async () => {
    const credential = await seedDockerCredential('docker-token-route', {
      scopes: [
        { action: 'pull', target: 'team/api' },
        { action: 'push', target: 'team/api' },
      ],
    });
    const response = await fetchDocker(
      '/v2/token?service=docker.example.test&scope=repository:team/api:pull,push,delete',
      {
        headers: { Authorization: `Basic ${btoa(`user:${credential.secret}`)}` },
      },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    await expect(response.json()).resolves.toMatchObject({
      expires_in: 900,
      access: [{ type: 'repository', name: 'team/api', actions: ['pull', 'push'] }],
    });
  });

  it('answers HEAD with 405 and creates no session', async () => {
    const credential = await seedDockerCredential('docker-token-head', {
      scopes: [{ action: 'pull', target: 'team/api' }],
    });
    const response = await fetchDocker('/v2/token?scope=repository:team/api:pull', {
      method: 'HEAD',
      headers: { Authorization: `Basic ${btoa(`user:${credential.secret}`)}` },
    });
    expect(response.status).toBe(405);
    const session = await testEnv.DB.prepare(
      'SELECT 1 FROM docker_bearer_sessions WHERE credential_id = ?',
    )
      .bind(credential.id)
      .first();
    expect(session).toBeNull();
  });

  it('ignores the Basic username, so it may be empty', async () => {
    const credential = await seedDockerCredential('docker-token-empty-username', {
      scopes: [{ action: 'pull', target: 'team/api' }],
    });
    const response = await fetchDocker('/v2/token?scope=repository:team/api:pull', {
      headers: { Authorization: `Basic ${btoa(`:${credential.secret}`)}` },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      access: [{ type: 'repository', name: 'team/api', actions: ['pull'] }],
    });
  });

  it('records credential last use at the token endpoint with a five minute throttle', async () => {
    const credential = await seedDockerCredential('docker-token-last-used', {
      scopes: [{ action: 'pull', target: 'team/api' }],
    });
    const lastUsed = async () =>
      (
        await testEnv.DB.prepare('SELECT last_used_at FROM docker_credentials WHERE id = ?')
          .bind(credential.id)
          .first<{ last_used_at: number | null }>()
      )?.last_used_at ?? null;
    const background: Array<Promise<unknown>> = [];
    const exchange = () =>
      fetchDocker(
        '/v2/token?scope=repository:team/api:pull',
        { headers: { Authorization: `Basic ${btoa(`user:${credential.secret}`)}` } },
        {},
        background,
      );

    expect(await lastUsed()).toBeNull();
    expect((await exchange()).status).toBe(200);
    await vi.waitFor(async () => expect(await lastUsed()).toEqual(expect.any(Number)));

    const recent = Math.floor(Date.now() / 1000) - 60;
    await testEnv.DB.prepare('UPDATE docker_credentials SET last_used_at = ? WHERE id = ?')
      .bind(recent, credential.id)
      .run();
    background.length = 0;
    expect((await exchange()).status).toBe(200);
    // The throttled write was started in the background; wait for it to finish.
    expect(background.length).toBeGreaterThan(0);
    await Promise.all(background);
    expect(await lastUsed()).toBe(recent);

    await testEnv.DB.prepare('UPDATE docker_credentials SET last_used_at = ? WHERE id = ?')
      .bind(recent - 3600, credential.id)
      .run();
    const form = await fetchDocker('/v2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        username: 'user',
        password: credential.secret,
      }),
    });
    expect(form.status).toBe(200);
    await vi.waitFor(async () => expect(await lastUsed()).toBeGreaterThan(recent));
  });

  it('exchanges an OAuth2 password grant the way containerd clients send it', async () => {
    const credential = await seedDockerCredential('docker-token-oauth', {
      scopes: [
        { action: 'pull', target: 'team/oauth' },
        { action: 'push', target: 'team/oauth' },
      ],
    });
    const granted = await postTokenForm({
      grant_type: 'password',
      username: 'user',
      password: credential.secret,
      service: 'docker.example.test',
      client_id: 'buildkit',
      scope: 'repository:team/oauth:pull,push repository:team/other:pull',
    });
    const grantedBody = await granted.json<{ access_token: string; scope: string }>();
    const pull = await fetchDocker('/v2/team/oauth/tags/list', {
      headers: { Authorization: `Bearer ${grantedBody.access_token}` },
    });
    const wrongPassword = await postTokenForm({
      grant_type: 'password',
      username: 'user',
      password: 'dck_wrong',
    });
    const refresh = await postTokenForm({ grant_type: 'refresh_token', refresh_token: 'x' });

    expect(granted.status).toBe(200);
    expect(grantedBody).toMatchObject({
      token_type: 'Bearer',
      scope: 'repository:team/oauth:pull,push',
    });
    expect(pull.status).not.toBe(401);
    expect(wrongPassword.status).toBe(401);
    await expect(wrongPassword.json()).resolves.toMatchObject({ error: 'invalid_grant' });
    expect(refresh.status).toBe(400);
    await expect(refresh.json()).resolves.toMatchObject({ error: 'unsupported_grant_type' });
  });

  it('rejects oversized OAuth2 token forms without reading them in full', async () => {
    const response = await fetchDocker('/v2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        username: 'user',
        password: 'x'.repeat(70 * 1024),
      }).toString(),
    });
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_request' });
  });

  it('grants every scope in a space-separated scope value copied from a challenge', async () => {
    const credential = await seedDockerCredential('docker-token-space-scopes', {
      scopes: [
        { action: 'pull', target: 'team/dest' },
        { action: 'push', target: 'team/dest' },
        { action: 'pull', target: 'team/source' },
      ],
    });
    const response = await fetchDocker(
      `/v2/token?service=docker.example.test&scope=${encodeURIComponent(
        'repository:team/dest:pull,push repository:team/source:pull',
      )}`,
      { headers: { Authorization: `Basic ${btoa(`user:${credential.secret}`)}` } },
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      access: [
        { type: 'repository', name: 'team/dest', actions: ['pull', 'push'] },
        { type: 'repository', name: 'team/source', actions: ['pull'] },
      ],
    });
  });

  it('accepts Docker bearer token exchange via POST', async () => {
    const credential = await seedDockerCredential('docker-token-post-route', {
      scopes: [{ action: 'pull', target: 'team/post-api' }],
    });
    const response = await fetchDocker(
      '/v2/token?service=docker.example.test&scope=repository:team/post-api:pull',
      {
        method: 'POST',
        headers: { Authorization: `Basic ${btoa(`user:${credential.secret}`)}` },
      },
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      access: [{ type: 'repository', name: 'team/post-api', actions: ['pull'] }],
    });
  });

  it('rejects token exchange when Basic credentials are invalid', async () => {
    const invalid = await fetchDocker('/v2/token?scope=repository:team/api:pull', {
      headers: { Authorization: `Basic ${btoa('user:dck_invalid')}` },
    });
    expect(invalid.status).toBe(401);
  });

  it('issues scope-less anonymous tokens that do not unlock private repositories', async () => {
    const anonymous = await fetchDocker('/v2/token?scope=repository:team/api:pull');
    const body = await anonymous.json<{ token: string; access: Array<unknown> }>();

    expect(anonymous.status).toBe(200);
    expect(body.access).toEqual([]);

    const pull = await fetchDocker('/v2/team/api/manifests/latest', {
      headers: { Authorization: `Bearer ${body.token}` },
    });
    expect(pull.status).toBe(401);
  });

  it('allows anonymous pulls of public repositories while auth is required', async () => {
    await testEnv.DB.prepare(
      "INSERT OR IGNORE INTO docker_repositories (name, normalized_name, visibility) VALUES (?, ?, 'public')",
    )
      .bind('team/open', 'team/open')
      .run();

    const publicTags = await fetchDocker('/v2/team/open/tags/list');
    const privateTags = await fetchDocker('/v2/team/closed/tags/list');
    const publicPush = await fetchDocker('/v2/team/open/blobs/uploads/', { method: 'POST' });

    expect(publicTags.status).toBe(200);
    expect(privateTags.status).toBe(401);
    expect(publicPush.status).toBe(401);
  });

  it('challenges the base route without credentials even when anonymous pulls are enabled', async () => {
    const response = await fetchDocker('/v2/', {}, { DOCKER_REQUIRE_AUTH: 'false' });
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toContain('Bearer realm=');
  });

  it('deduplicates repeated scopes and rejects token requests exceeding the scope cap', async () => {
    const credential = await seedDockerCredential('docker-token-scope-cap', {
      scopes: [{ action: 'pull', target: 'team/*' }],
    });
    const authHeader = { Authorization: `Basic ${btoa(`user:${credential.secret}`)}` };
    const repeated = await fetchDocker(
      '/v2/token?scope=repository:team/api:pull,pull&scope=repository:team/api:pull',
      { headers: authHeader },
    );
    expect(repeated.status).toBe(200);
    await expect(repeated.json()).resolves.toMatchObject({
      access: [{ type: 'repository', name: 'team/api', actions: ['pull'] }],
    });

    const tooMany = Array.from({ length: 33 }, (_, index) => `repository:team/r${index}:pull`);
    const getRejected = await fetchDocker(
      `/v2/token?scope=${encodeURIComponent(tooMany.join(' '))}`,
      { headers: authHeader },
    );
    expect(getRejected.status).toBe(400);

    const formRejected = await postTokenForm({
      grant_type: 'password',
      username: 'user',
      password: credential.secret,
      scope: tooMany.join(' '),
    });
    expect(formRejected.status).toBe(400);
    await expect(formRejected.json()).resolves.toMatchObject({ error: 'invalid_scope' });

    const sessionCount = await testEnv.DB.prepare(
      'SELECT COUNT(*) AS count FROM docker_bearer_sessions WHERE credential_id = ?',
    )
      .bind(credential.id)
      .first<{ count: number }>();
    // Only the valid repeated-scope exchange persisted a session; both rejected requests did not.
    expect(sessionCount?.count).toBe(1);
  });
});

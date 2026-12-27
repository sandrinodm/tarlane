import { beforeAll, describe, expect, it } from 'vitest';

import {
  applyDockerTestMigrations,
  dockerBearerHeader,
  fetchDocker,
  seedDockerCredential,
  testEnv,
} from '../../test/docker-auth.ts';

describe('Docker catalog route', () => {
  beforeAll(applyDockerTestMigrations);

  it('requires catalog scope and paginates repositories', async () => {
    const credential = await seedDockerCredential('catalog-route-reader', {
      scopes: [{ entity: 'registry', action: 'catalog', target: 'catalog' }],
    });
    await seedRepositories(['team/a', 'team/b', 'team/c']);
    const headers = await dockerBearerHeader(credential, ['registry:catalog:*']);

    const unauthenticated = await fetchDocker('/v2/_catalog');
    const first = await fetchDocker('/v2/_catalog?n=2', { headers });
    const second = await fetchDocker('/v2/_catalog?n=2&last=team/b', { headers });

    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get('WWW-Authenticate')).toContain('scope="registry:catalog:*"');
    expect(first.status).toBe(200);
    expect(first.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(first.headers.get('Vary')).toBe('Authorization');
    expect(first.headers.get('Link')).toBe('</v2/_catalog?n=2&last=team%2Fb>; rel="next"');
    await expect(first.json()).resolves.toEqual({ repositories: ['team/a', 'team/b'] });
    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toEqual({ repositories: ['team/c'] });
  });

  it('answers n=0 with an empty page and no Link, and still rejects invalid n', async () => {
    const credential = await seedDockerCredential('catalog-route-zero', {
      scopes: [{ entity: 'registry', action: 'catalog', target: 'catalog' }],
    });
    await seedRepositories(['team/zero-a', 'team/zero-b']);
    const headers = await dockerBearerHeader(credential, ['registry:catalog:*']);
    const zero = await fetchDocker('/v2/_catalog?n=0', { headers });
    const blank = await fetchDocker('/v2/_catalog?n=', { headers });
    const negative = await fetchDocker('/v2/_catalog?n=-1', { headers });

    expect(zero.status).toBe(200);
    expect(zero.headers.get('Link')).toBeNull();
    await expect(zero.json()).resolves.toEqual({ repositories: [] });
    expect(blank.status).toBe(400);
    expect(negative.status).toBe(400);
  });
});

async function seedRepositories(names: Array<string>) {
  await Promise.all(
    names.map((name) =>
      testEnv.DB.prepare(
        'INSERT OR IGNORE INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
      )
        .bind(name, name)
        .run(),
    ),
  );
}

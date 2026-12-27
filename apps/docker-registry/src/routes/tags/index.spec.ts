import { beforeAll, describe, expect, it } from 'vitest';

import {
  applyDockerTestMigrations,
  dockerBearerHeader,
  fetchDocker,
  seedDockerCredential,
  testEnv,
} from '../../test/docker-auth.ts';

describe('Docker tag routes', () => {
  beforeAll(applyDockerTestMigrations);

  it('lists tags in lexical order', async () => {
    const credential = await seedDockerCredential('tag-route-reader', {
      scopes: [{ action: 'pull', target: 'team/tags' }],
    });
    await seedTags('team/tags', ['1.0.0', '2.0.0', 'latest']);
    const headers = await dockerBearerHeader(credential, ['repository:team/tags:pull']);
    const response = await fetchDocker('/v2/team/tags/tags/list', { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(response.headers.get('Vary')).toBe('Authorization');
    await expect(response.json()).resolves.toEqual({
      name: 'team/tags',
      tags: ['1.0.0', '2.0.0', 'latest'],
    });
  });

  it('paginates tags with n, last, and Link', async () => {
    const credential = await seedDockerCredential('tag-route-pagination', {
      scopes: [{ action: 'pull', target: 'team/page' }],
    });
    await seedTags('team/page', ['1.0.0', '2.0.0', '3.0.0']);
    const headers = await dockerBearerHeader(credential, ['repository:team/page:pull']);
    const first = await fetchDocker('/v2/team/page/tags/list?n=2', { headers });
    const second = await fetchDocker('/v2/team/page/tags/list?n=2&last=2.0.0', { headers });

    expect(first.status).toBe(200);
    expect(first.headers.get('Link')).toBe('</v2/team/page/tags/list?n=2&last=2.0.0>; rel="next"');
    await expect(first.json()).resolves.toEqual({ name: 'team/page', tags: ['1.0.0', '2.0.0'] });
    expect(second.status).toBe(200);
    expect(second.headers.get('Link')).toBeNull();
    await expect(second.json()).resolves.toEqual({ name: 'team/page', tags: ['3.0.0'] });
  });

  it('orders tags case-insensitively and paginates with a cursor in the same order', async () => {
    const credential = await seedDockerCredential('tag-route-case', {
      scopes: [{ action: 'pull', target: 'team/case' }],
    });
    await seedTags('team/case', ['a', 'B', 'c', 'A', 'b']);
    const headers = await dockerBearerHeader(credential, ['repository:team/case:pull']);
    const all = await fetchDocker('/v2/team/case/tags/list', { headers });
    const afterA = await fetchDocker('/v2/team/case/tags/list?last=a', { headers });
    const first = await fetchDocker('/v2/team/case/tags/list?n=2', { headers });
    const second = await fetchDocker('/v2/team/case/tags/list?n=2&last=a', { headers });
    const third = await fetchDocker('/v2/team/case/tags/list?n=2&last=B', { headers });

    // Case-insensitive alphanumeric order; tags that differ only in case sort by their exact text.
    await expect(all.json()).resolves.toMatchObject({ tags: ['A', 'a', 'B', 'b', 'c'] });
    await expect(afterA.json()).resolves.toMatchObject({ tags: ['B', 'b', 'c'] });
    await expect(first.json()).resolves.toMatchObject({ tags: ['A', 'a'] });
    await expect(second.json()).resolves.toMatchObject({ tags: ['B', 'b'] });
    await expect(third.json()).resolves.toMatchObject({ tags: ['b', 'c'] });
  });

  it('answers n=0 with an empty page, 404 for unknown repositories, and 400 for empty n', async () => {
    const credential = await seedDockerCredential('tag-route-edge', {
      scopes: [{ action: 'pull', target: 'team/*' }],
    });
    await seedTags('team/edge', ['1.0.0']);
    await testEnv.DB.prepare(
      'INSERT OR IGNORE INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
    )
      .bind('team/empty-repo', 'team/empty-repo')
      .run();
    const headers = await dockerBearerHeader(credential, [
      'repository:team/edge:pull',
      'repository:team/empty-repo:pull',
      'repository:team/nope:pull',
    ]);
    const zero = await fetchDocker('/v2/team/edge/tags/list?n=0', { headers });
    const zeroUnknown = await fetchDocker('/v2/team/nope/tags/list?n=0', { headers });
    const unknown = await fetchDocker('/v2/team/nope/tags/list', { headers });
    const empty = await fetchDocker('/v2/team/empty-repo/tags/list', { headers });
    const blank = await fetchDocker('/v2/team/edge/tags/list?n=', { headers });

    expect(zero.status).toBe(200);
    expect(zero.headers.get('Link')).toBeNull();
    await expect(zero.json()).resolves.toEqual({ name: 'team/edge', tags: [] });
    expect(zeroUnknown.status).toBe(404);
    expect(unknown.status).toBe(404);
    await expect(unknown.json()).resolves.toMatchObject({ errors: [{ code: 'NAME_UNKNOWN' }] });
    expect(empty.status).toBe(200);
    await expect(empty.json()).resolves.toEqual({ name: 'team/empty-repo', tags: [] });
    expect(blank.status).toBe(400);
  });
});

async function seedTags(repository: string, tags: Array<string>) {
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
  )
    .bind(repository, repository)
    .run();
  await Promise.all(
    tags.map(async (tag) => {
      const digest = `sha256:${crypto.randomUUID().replaceAll('-', '').padEnd(64, '0').slice(0, 64)}`;
      await testEnv.DB.prepare(
        `
          INSERT INTO docker_manifests (repository_name, digest, media_type, size, manifest_json, r2_key)
          VALUES (?, ?, 'application/vnd.oci.image.manifest.v1+json', 2, '{}', ?)
        `,
      )
        .bind(repository, digest, `docker/manifests/${repository}/${digest}.json`)
        .run();
      await testEnv.DB.prepare(
        'INSERT INTO docker_tags (repository_name, tag, manifest_digest) VALUES (?, ?, ?)',
      )
        .bind(repository, tag, digest)
        .run();
    }),
  );
}

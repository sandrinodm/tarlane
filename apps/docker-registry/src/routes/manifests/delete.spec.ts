import { beforeAll, describe, expect, it, vi } from 'vitest';

import { beforeD1Statement } from '../../test/d1-spy.ts';
import {
  applyDockerTestMigrations,
  dockerBearerHeader,
  fetchDocker,
  seedDockerCredential,
  testEnv,
} from '../../test/docker-auth.ts';

describe('Docker manifest delete route', () => {
  beforeAll(applyDockerTestMigrations);

  it('is disabled unless DOCKER_ENABLE_DELETE is true', async () => {
    const credential = await seedDockerCredential('delete-route-disabled', {
      scopes: [{ action: 'delete', target: 'team/delete-disabled' }],
    });
    const digest = await seedManifest('team/delete-disabled', 'latest');
    const headers = await dockerBearerHeader(credential, [
      'repository:team/delete-disabled:delete',
    ]);
    const response = await fetchDocker(`/v2/team/delete-disabled/manifests/${digest}`, {
      method: 'DELETE',
      headers,
    });
    expect(response.status).toBe(405);
    await expect(response.json()).resolves.toMatchObject({ errors: [{ code: 'UNSUPPORTED' }] });
  });

  it('deleting by tag removes only the tag pointer', async () => {
    const credential = await seedDockerCredential('delete-route-tag', {
      scopes: [{ action: 'delete', target: 'team/delete-tag' }],
    });
    const digest = await seedManifest('team/delete-tag', 'latest');
    const headers = await dockerBearerHeader(credential, ['repository:team/delete-tag:delete']);
    const response = await fetchDocker(
      '/v2/team/delete-tag/manifests/latest',
      { method: 'DELETE', headers },
      { DOCKER_ENABLE_DELETE: 'true' },
    );
    expect(response.status).toBe(202);
    await expect(
      testEnv.DB.prepare('SELECT tag FROM docker_tags WHERE repository_name = ? AND tag = ?')
        .bind('team/delete-tag', 'latest')
        .first(),
    ).resolves.toBeNull();
    await expect(
      testEnv.DB.prepare(
        'SELECT deleted_at FROM docker_manifests WHERE repository_name = ? AND digest = ?',
      )
        .bind('team/delete-tag', digest)
        .first<{ deleted_at: number | null }>(),
    ).resolves.toEqual({ deleted_at: null });
    await expect(
      testEnv.DB.prepare(
        "SELECT event_type, artifact_reference FROM audit_logs WHERE event_type = 'docker.manifest.delete' AND artifact_name = ?",
      )
        .bind('team/delete-tag')
        .first(),
    ).resolves.toMatchObject({
      event_type: 'docker.manifest.delete',
      artifact_reference: 'latest',
    });
  });

  it('deleting by digest marks the manifest deleted and removes tag pointers', async () => {
    const credential = await seedDockerCredential('delete-route-digest', {
      scopes: [{ action: 'delete', target: 'team/delete-digest' }],
    });
    const digest = await seedManifest('team/delete-digest', 'latest');
    const headers = await dockerBearerHeader(credential, ['repository:team/delete-digest:delete']);
    const response = await fetchDocker(
      `/v2/team/delete-digest/manifests/${digest}`,
      { method: 'DELETE', headers },
      { DOCKER_ENABLE_DELETE: 'true' },
    );
    expect(response.status).toBe(202);
    await expect(
      testEnv.DB.prepare(
        'SELECT deleted_at FROM docker_manifests WHERE repository_name = ? AND digest = ?',
      )
        .bind('team/delete-digest', digest)
        .first<{ deleted_at: number | null }>(),
    ).resolves.toEqual({ deleted_at: expect.any(Number) });
    await expect(
      testEnv.DB.prepare('SELECT tag FROM docker_tags WHERE repository_name = ?')
        .bind('team/delete-digest')
        .first(),
    ).resolves.toBeNull();
    await expect(
      testEnv.DB.prepare(
        "SELECT event_type, artifact_reference FROM audit_logs WHERE event_type = 'docker.manifest.delete' AND artifact_name = ?",
      )
        .bind('team/delete-digest')
        .first(),
    ).resolves.toMatchObject({ event_type: 'docker.manifest.delete', artifact_reference: digest });
  });
});

describe('manifest delete audit failures', () => {
  beforeAll(applyDockerTestMigrations);

  it('still answers 202 when the audit write fails after the delete committed', async () => {
    const credential = await seedDockerCredential('delete-route-audit-fails', {
      scopes: [{ action: 'delete', target: 'team/delete-audit' }],
    });
    const digest = await seedManifest('team/delete-audit', 'latest');
    const headers = await dockerBearerHeader(credential, ['repository:team/delete-audit:delete']);
    const failed = vi.fn<() => void>();
    const byTag = await fetchDocker(
      '/v2/team/delete-audit/manifests/latest',
      { method: 'DELETE', headers },
      { DOCKER_ENABLE_DELETE: 'true', DB: failingAuditDatabase(failed) },
    );
    const byDigest = await fetchDocker(
      `/v2/team/delete-audit/manifests/${digest}`,
      { method: 'DELETE', headers },
      { DOCKER_ENABLE_DELETE: 'true', DB: failingAuditDatabase(failed) },
    );

    expect(byTag.status).toBe(202);
    expect(byDigest.status).toBe(202);
    expect(failed).toHaveBeenCalledTimes(2);
    await expect(
      testEnv.DB.prepare(
        'SELECT deleted_at FROM docker_manifests WHERE repository_name = ? AND digest = ?',
      )
        .bind('team/delete-audit', digest)
        .first<{ deleted_at: number | null }>(),
    ).resolves.toEqual({ deleted_at: expect.any(Number) });
  });
});

function failingAuditDatabase(failed: () => void): D1Database {
  return beforeD1Statement(
    testEnv,
    (sql) => sql.includes('INSERT INTO audit_logs'),
    () => {
      failed();
      return Promise.reject(new Error('injected audit failure'));
    },
  ).DB;
}

async function seedManifest(repository: string, tag: string): Promise<string> {
  const digest = `sha256:${crypto.randomUUID().replaceAll('-', '').padEnd(64, '0').slice(0, 64)}`;
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
  )
    .bind(repository, repository)
    .run();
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
  return digest;
}

describe('manifest scope enforcement', () => {
  it.each(['blobs', 'tags', 'referrers', 'manifests'])(
    'denies tokens for other repositories on tags named %s',
    async (tag) => {
      const credential = await seedDockerCredential(`scope-marker-${tag}`, {
        scopes: [{ action: 'pull', target: 'team/allowed' }],
      });
      const headers = await dockerBearerHeader(credential, ['repository:team/allowed:pull']);
      const response = await fetchDocker(`/v2/team/victim/manifests/${tag}`, { headers });
      expect(response.status).toBe(403);
    },
  );
});

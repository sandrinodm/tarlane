import { beforeAll, describe, expect, it } from 'vitest';

import { sha256Digest } from '../../test/bytes.ts';
import { beforeD1Statement } from '../../test/d1-spy.ts';
import {
  applyDockerTestMigrations,
  dockerBearerHeader,
  fetchDocker,
  seedDockerCredential,
  testEnv,
} from '../../test/docker-auth.ts';

const INDEX_MEDIA_TYPE = 'application/vnd.oci.image.index.v1+json';

const DELETES_ON = { DOCKER_ENABLE_DELETE: 'true' };

describe('manifests that a live index names', () => {
  beforeAll(applyDockerTestMigrations);

  it('refuses to delete a child until its index is deleted', async () => {
    const { repository, headers, push } = await setUp();
    const child = await push(index({ annotations: { platform: 'amd64' } }), 'amd64');
    const parent = await push(index({ manifests: [descriptor(child)] }), 'latest');

    const refused = await remove(repository, child.digest, headers);
    expect(refused.status).toBe(409);
    await expect(refused.json()).resolves.toMatchObject({
      errors: [{ code: 'DENIED', detail: [parent.digest] }],
    });
    const stillThere = await fetchDocker(`/v2/${repository}/manifests/amd64`, { headers });
    expect(stillThere.status).toBe(200);

    expect((await remove(repository, parent.digest, headers)).status).toBe(202);
    expect((await remove(repository, child.digest, headers)).status).toBe(202);
    expect((await remove(repository, child.digest, headers)).status).toBe(404);
  });

  it('answers 404 for a child that was deleted while its index stayed', async () => {
    const { repository, headers, push } = await setUp();
    const child = await push(index({ annotations: { platform: 'arm64' } }), 'arm64');
    await push(index({ manifests: [descriptor(child)] }), 'latest');
    await testEnv.DB.prepare(
      'UPDATE docker_manifests SET deleted_at = unixepoch() WHERE repository_name = ? AND digest = ?',
    )
      .bind(repository, child.digest)
      .run();

    expect((await remove(repository, child.digest, headers)).status).toBe(404);
  });

  it('deletes an image that a signature names as its subject', async () => {
    const { repository, headers, push } = await setUp();
    const image = await push(index({ annotations: { signed: 'yes' } }), 'latest');
    await push(index({ subject: descriptor(image) }), 'signature');

    expect((await remove(repository, image.digest, headers)).status).toBe(202);
  });
});

describe('concurrent tag and manifest deletes', () => {
  beforeAll(applyDockerTestMigrations);

  it('audits the digest the tag pointed at when it was deleted', async () => {
    const { repository, headers, push } = await setUp();
    const first = await push(index({ annotations: { build: '1' } }), 'latest');
    const second = await push(index({ annotations: { build: '2' } }), 'other');
    const moved = beforeD1Statement(
      testEnv,
      (sql) => sql.includes('DELETE FROM docker_tags'),
      async () => {
        await testEnv.DB.prepare(
          "UPDATE docker_tags SET manifest_digest = ? WHERE repository_name = ? AND tag = 'latest'",
        )
          .bind(second.digest, repository)
          .run();
      },
    );
    const response = await fetchDocker(
      `/v2/${repository}/manifests/latest`,
      { method: 'DELETE', headers },
      { ...DELETES_ON, DB: moved.DB },
    );
    expect(response.status).toBe(202);
    const audit = await testEnv.DB.prepare(
      "SELECT target_id FROM audit_logs WHERE event_type = 'docker.manifest.delete' AND artifact_name = ?",
    )
      .bind(repository)
      .first();
    expect(first.digest).not.toBe(second.digest);
    expect(audit).toEqual({ target_id: second.digest });
  });
});

describe('manifest requests that store or pull nothing', () => {
  beforeAll(applyDockerTestMigrations);

  it.each([
    ['-bad', 'TAG_INVALID'],
    ['sha256:nothex', 'DIGEST_INVALID'],
  ])('answers a push to %s with 400 %s', async (reference, code) => {
    const { repository, headers } = await setUp();
    const response = await fetchDocker(`/v2/${repository}/manifests/${reference}`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': INDEX_MEDIA_TYPE },
      body: index({}),
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ errors: [{ code }] });
  });

  it.each([
    ['HEAD', null],
    ['GET', expect.any(Number)],
  ])('records the pull time after %s as %s', async (method, pulled) => {
    const { repository, headers, push } = await setUp();
    await push(index({}), 'latest');
    const background: Array<Promise<unknown>> = [];
    const response = await fetchDocker(
      `/v2/${repository}/manifests/latest`,
      { method, headers },
      {},
      background,
    );
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    await Promise.all(background);
    const row = await testEnv.DB.prepare(
      'SELECT last_pulled_at FROM docker_manifests WHERE repository_name = ?',
    )
      .bind(repository)
      .first();
    expect(row).toEqual({ last_pulled_at: pulled });
  });
});

/**
 * Seeds a credential for a new repository and returns a helper that pushes to it.
 */
async function setUp() {
  const repository = `team/refs-${crypto.randomUUID()}`;
  const credential = await seedDockerCredential(repository, {
    scopes: [{ action: 'admin', target: repository }],
  });
  const headers = await dockerBearerHeader(credential, [
    `repository:${repository}:pull,push,delete`,
  ]);
  const push = async (body: Uint8Array, tag: string) => {
    const response = await fetchDocker(`/v2/${repository}/manifests/${tag}`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': INDEX_MEDIA_TYPE },
      body,
    });
    expect(response.status).toBe(201);
    return { digest: await sha256Digest(body), size: body.byteLength };
  };
  return { repository, headers, push };
}

/**
 * Optional fields of a test index.
 */
type IndexFields = {
  annotations?: Record<string, string>;
  manifests?: Array<ReturnType<typeof descriptor>>;
  subject?: ReturnType<typeof descriptor>;
};

/**
 * Encodes an image index with some extra fields.
 */
function index(fields: IndexFields): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({ schemaVersion: 2, mediaType: INDEX_MEDIA_TYPE, manifests: [], ...fields }),
  );
}

/**
 * Descriptor of a pushed index.
 */
function descriptor(manifest: { digest: string; size: number }) {
  return { mediaType: INDEX_MEDIA_TYPE, ...manifest };
}

/**
 * Deletes a manifest by digest with deletes switched on.
 */
function remove(repository: string, digest: string, headers: Record<string, string>) {
  return fetchDocker(
    `/v2/${repository}/manifests/${digest}`,
    { method: 'DELETE', headers },
    DELETES_ON,
  );
}

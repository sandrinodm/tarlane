import { beforeAll, describe, expect, it } from 'vitest';

import type { SeededDockerCredential } from '../test/docker-auth.ts';

import { sha256Digest } from '../test/bytes.ts';
import {
  applyDockerTestMigrations,
  dockerBearerHeader,
  fetchDocker,
  removeRepositoryGrant,
  seedDockerCredential,
  seedRepositoryGrant,
  testEnv,
} from '../test/docker-auth.ts';

const INDEX_MEDIA_TYPE = 'application/vnd.oci.image.index.v1+json';

/**
 * What changes while a request body is still arriving.
 */
type Change = (credential: SeededDockerCredential, grantId: string) => Promise<D1Result | void>;

/**
 * Role of the pushing credential's owner when the push starts.
 */
type OwnerRole = 'admin' | 'member';

const revocations: Array<[string, number, Change, OwnerRole]> = [
  [
    'the credential is revoked',
    401,
    (credential) =>
      testEnv.DB.prepare('UPDATE docker_credentials SET revoked_at = unixepoch() WHERE id = ?')
        .bind(credential.id)
        .run(),
    'member',
  ],
  [
    'the credential expires',
    401,
    (credential) =>
      testEnv.DB.prepare('UPDATE docker_credentials SET expires_at = unixepoch() - 1 WHERE id = ?')
        .bind(credential.id)
        .run(),
    'member',
  ],
  [
    'the CIDR rules exclude the caller',
    401,
    (credential) =>
      testEnv.DB.prepare('UPDATE docker_credentials SET cidr_whitelist_json = ? WHERE id = ?')
        .bind(JSON.stringify(['203.0.113.0/24']), credential.id)
        .run(),
    'member',
  ],
  [
    'the bearer session is revoked',
    401,
    (credential) =>
      testEnv.DB.prepare(
        'UPDATE docker_bearer_sessions SET revoked_at = unixepoch() WHERE credential_id = ?',
      )
        .bind(credential.id)
        .run(),
    'member',
  ],
  [
    'the owner loses the grant',
    403,
    (_credential, grantId) => removeRepositoryGrant(grantId),
    'member',
  ],
  [
    'an administrator without a grant is demoted',
    403,
    async (credential, grantId) => {
      await removeRepositoryGrant(grantId);
      await testEnv.DB.prepare("UPDATE users SET role = 'member' WHERE id = ?")
        .bind(credential.ownerUserId)
        .run();
    },
    'admin',
  ],
];

const expiry: Change = (credential) =>
  testEnv.DB.prepare(
    'UPDATE docker_bearer_sessions SET expires_at = unixepoch() - 1 WHERE credential_id = ?',
  )
    .bind(credential.id)
    .run();

describe('access that changes while a request body is read', () => {
  beforeAll(applyDockerTestMigrations);

  it.each(revocations)(
    'publishes no manifest when %s',
    async (_name, status, change, ownerRole) => {
      const { repository, response } = await pushManifest(change, ownerRole);
      expect(response.status).toBe(status);
      await expect(countRows('docker_manifests', repository)).resolves.toBe(0);
      await expect(countRows('docker_tags', repository)).resolves.toBe(0);
    },
  );

  it.each(revocations)('links no blob when %s', async (_name, status, change, ownerRole) => {
    const single = await pushBlob(change, 'single', ownerRole);
    expect(single.response.status).toBe(status);
    await expect(countRows('docker_repository_blobs', single.repository)).resolves.toBe(0);

    const resumable = await pushBlob(change, 'resumable', ownerRole);
    expect(resumable.response.status).toBe(status);
    await expect(countRows('docker_repository_blobs', resumable.repository)).resolves.toBe(0);
  });

  it('finishes a write whose bearer token only expired meanwhile', async () => {
    expect((await pushManifest(expiry)).response.status).toBe(201);
    expect((await pushBlob(expiry, 'single')).response.status).toBe(201);
    expect((await pushBlob(expiry, 'resumable')).response.status).toBe(201);
  });
});

/**
 * Seeds a credential with push access to a new repository.
 */
async function seedPusher(ownerRole: OwnerRole) {
  const repository = `team/reauth-${crypto.randomUUID()}`;
  const credential = await seedDockerCredential(repository, {
    ownerRole,
    scopes: [
      { action: 'pull', target: repository },
      { action: 'push', target: repository },
    ],
  });
  const grantId = await seedRepositoryGrant(credential.ownerUserId, { repository });
  const headers = await dockerBearerHeader(credential, [`repository:${repository}:pull,push`]);
  return { repository, credential, grantId, headers };
}

/**
 * Pushes an empty index, applying `change` halfway through the body.
 */
async function pushManifest(change: Change, ownerRole: OwnerRole = 'member') {
  const { repository, credential, grantId, headers } = await seedPusher(ownerRole);
  const bytes = new TextEncoder().encode(
    JSON.stringify({ schemaVersion: 2, mediaType: INDEX_MEDIA_TYPE, manifests: [] }),
  );
  const response = await fetchDocker(`/v2/${repository}/manifests/latest`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': INDEX_MEDIA_TYPE },
    body: changingBody(bytes, () => change(credential, grantId)),
  });
  return { repository, response };
}

/**
 * Pushes a blob in one POST or with a session and a closing PUT, applying `change` halfway through
 * the body.
 */
async function pushBlob(
  change: Change,
  kind: 'single' | 'resumable',
  ownerRole: OwnerRole = 'member',
) {
  const { repository, credential, grantId, headers } = await seedPusher(ownerRole);
  const bytes = new TextEncoder().encode(`blob of ${repository}`);
  const digest = await sha256Digest(bytes);
  const uploads = `/v2/${repository}/blobs/uploads/`;
  const started =
    kind === 'single' ? null : await fetchDocker(uploads, { method: 'POST', headers });
  const response = await fetchDocker(
    `${started?.headers.get('Location') ?? uploads}?digest=${digest}`,
    {
      method: kind === 'single' ? 'POST' : 'PUT',
      headers,
      body: changingBody(bytes, () => change(credential, grantId)),
    },
  );
  return { repository, response };
}

/**
 * A body that applies `change` after its first bytes were read.
 */
function changingBody(
  bytes: Uint8Array,
  change: () => Promise<D1Result | void>,
): ReadableStream<Uint8Array> {
  let started = false;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!started) {
          started = true;
          controller.enqueue(bytes.slice(0, 4));
          return;
        }

        await change();
        controller.enqueue(bytes.slice(4));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * Counts a table's rows for one repository.
 */
async function countRows(
  table: 'docker_manifests' | 'docker_tags' | 'docker_repository_blobs',
  repository: string,
): Promise<number | undefined> {
  const row = await testEnv.DB.prepare(
    `SELECT COUNT(*) AS count FROM ${table} WHERE repository_name = ?`,
  )
    .bind(repository)
    .first<{ count: number }>();
  return row?.count;
}

import { applyD1Migrations } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Env } from '../env.ts';

import { testEnv } from '../test/env.ts';
import {
  headers,
  publishDocument,
  put,
  seedOrganization,
  seedPublishGrant,
  seedToken,
} from '../test/npm-fixtures.ts';
import { fetchWithRegistryAuthRequired } from '../test/registry-auth.ts';

vi.setConfig({ testTimeout: 30_000 });

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Name no other test uses.
 */
function unique(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

/**
 * A request body that runs `during` after its first half was read.
 */
function bodyInterruptedBy(json: string, during: () => Promise<D1Result | Response>) {
  const bytes = new TextEncoder().encode(json);
  const middle = Math.floor(bytes.byteLength / 2);
  let started = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!started) {
        started = true;
        controller.enqueue(bytes.subarray(0, middle));
        return;
      }

      await during();
      controller.enqueue(bytes.subarray(middle));
      controller.close();
    },
  });
}

/**
 * The test bindings with a bucket that runs `during` before the first matching put.
 */
function envInterruptedBy(
  matches: (key: string) => boolean,
  during: () => Promise<D1Result | Response>,
) {
  const state = { interrupted: false, keys: new Array<string>() };
  const binding = testEnv.BUCKET;
  const bucket: R2Bucket = {
    async put(key: string, value: Parameters<R2Bucket['put']>[1], options?: R2PutOptions) {
      state.keys.push(key);
      if (!state.interrupted && matches(key)) {
        state.interrupted = true;
        await during();
      }

      return binding.put(key, value, options);
    },
    head: binding.head.bind(binding),
    get: binding.get.bind(binding),
    delete: binding.delete.bind(binding),
    list: binding.list.bind(binding),
    createMultipartUpload: binding.createMultipartUpload.bind(binding),
    resumeMultipartUpload: binding.resumeMultipartUpload.bind(binding),
  };
  const env: Env = { ...testEnv, BUCKET: bucket };
  return { env, state };
}

/**
 * Revokes a token by its name.
 */
function revoke(tokenName: string) {
  return testEnv.DB.prepare('UPDATE npm_tokens SET revoked_at = unixepoch() WHERE name = ?')
    .bind(tokenName)
    .run();
}

/**
 * Counts the rows a query selects for one package.
 */
async function countFor(table: string, packageName: string): Promise<number | undefined> {
  const row = await testEnv.DB.prepare(
    `SELECT count(*) AS total FROM ${table} WHERE package_name = ?`,
  )
    .bind(packageName)
    .first<{ total: number }>();
  return row?.total;
}

/**
 * Publishes a document through an env.
 */
function publish(env: Env, token: string, packageName: string, version: string) {
  return fetchWithRegistryAuthRequired(env, `/${encodeURIComponent(packageName)}`, {
    method: 'PUT',
    headers: headers(token),
    body: JSON.stringify(publishDocument(packageName, version)),
  });
}

/**
 * Stages a document through an env.
 */
function stage(env: Env, token: string, packageName: string, version: string) {
  return fetchWithRegistryAuthRequired(env, `/-/stage/package/${encodeURIComponent(packageName)}`, {
    method: 'POST',
    headers: headers(token),
    body: JSON.stringify(publishDocument(packageName, version)),
  });
}

/**
 * Lists the staged objects among the keys a request wrote that still exist.
 */
async function remainingStagedObjects(keys: ReadonlyArray<string>): Promise<Array<string>> {
  const staged = keys.filter((key) => key.startsWith('_staged/'));
  const objects = await Promise.all(staged.map((key) => testEnv.BUCKET.head(key)));
  return staged.filter((_key, index) => objects[index] !== null);
}

const trustBody = JSON.stringify([
  {
    type: 'github',
    claims: { repository: 'acme/widget', workflow_ref: { file: 'publish.yml' } },
    permissions: ['createPackage'],
  },
]);

describe('access lost while a request runs', () => {
  it('does not stage a version when the token is revoked during the upload', async () => {
    const tokenName = unique('stage-revoked');
    const token = await seedToken(tokenName);
    const packageName = unique('stage-revoked');
    const response = await fetchWithRegistryAuthRequired(
      testEnv,
      `/-/stage/package/${packageName}`,
      {
        method: 'POST',
        headers: headers(token),
        body: bodyInterruptedBy(JSON.stringify(publishDocument(packageName, '1.0.0')), () =>
          revoke(tokenName),
        ),
      },
    );
    expect(response.status).toBe(401);
    expect(await countFor('npm_staged_versions', packageName)).toBe(0);
  });

  it('does not add a trusted publisher when the token is revoked during the upload', async () => {
    const owner = await seedToken(unique('trust-owner'));
    const packageName = unique('trust-revoked');
    await put(owner, packageName, publishDocument(packageName, '1.0.0'));
    const provider = vi.fn<typeof fetch>(async () => Response.json({ id: 77, owner: { id: 78 } }));
    vi.stubGlobal('fetch', provider);
    const tokenName = unique('trust-revoked');
    const token = await seedToken(tokenName);
    const response = await fetchWithRegistryAuthRequired(
      testEnv,
      `/-/package/${packageName}/trust`,
      {
        method: 'POST',
        headers: headers(token),
        body: bodyInterruptedBy(trustBody, () => revoke(tokenName)),
      },
    );
    expect(response.status).toBe(401);
    expect(provider).not.toHaveBeenCalled();
    expect(await countFor('npm_workload_grants', packageName)).toBe(0);
  });

  it('does not add a trusted publisher when the token is revoked during the provider lookup', async () => {
    const packageName = unique('trust-lookup');
    const tokenName = unique('trust-lookup');
    const token = await seedToken(tokenName);
    await put(token, packageName, publishDocument(packageName, '1.0.0'));
    const provider = vi.fn<typeof fetch>(async () => {
      await revoke(tokenName);
      return Response.json({ id: 77, owner: { id: 78 } });
    });
    vi.stubGlobal('fetch', provider);
    const response = await fetchWithRegistryAuthRequired(
      testEnv,
      `/-/package/${packageName}/trust`,
      { method: 'POST', headers: headers(token), body: trustBody },
    );
    expect(provider).toHaveBeenCalled();
    expect(response.status).toBe(401);
    expect(await countFor('npm_workload_grants', packageName)).toBe(0);
  });
});

describe('package changes while a version is published or staged', () => {
  it('refuses a publish when the policy starts to require two-factor during the upload', async () => {
    const admin = await seedToken(unique('policy-admin'));
    const packageName = unique('policy');
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    const { env, state } = envInterruptedBy(
      // Uploads are read into `_staged/`; the first other object follows validation.
      (key) => !key.startsWith('_staged/'),
      () =>
        testEnv.DB.prepare('UPDATE npm_packages SET publish_requires_tfa = 1 WHERE name = ?')
          .bind(packageName)
          .run(),
    );
    const response = await publish(env, admin, packageName, '1.1.0');
    expect(state.interrupted).toBe(true);
    expect(response.status).toBe(403);
    const later = await publish(testEnv, admin, packageName, '1.1.0');
    expect(await response.json()).toEqual(await later.json());
    expect(await countFor('npm_package_versions', packageName)).toBe(1);
  });

  it('does not stage a version that was published during the upload', async () => {
    const admin = await seedToken(unique('stage-race'));
    const packageName = unique('stage-race');
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    const { env, state } = envInterruptedBy(
      (key) => key.endsWith('/document.json'),
      () => put(admin, packageName, publishDocument(packageName, '1.1.0')),
    );
    const response = await stage(env, admin, packageName, '1.1.0');
    expect(state.interrupted).toBe(true);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: 'E_VERSION_EXISTS' });
    expect(await countFor('npm_staged_versions', packageName)).toBe(0);
    expect(await remainingStagedObjects(state.keys)).toEqual([]);
  });

  it('does not stage a version for an organization archived during the upload', async () => {
    const admin = await seedToken(unique('stage-archive'));
    const scope = `@${unique('archive')}`;
    await seedOrganization(scope);
    const packageName = `${scope}/widget`;
    const { env, state } = envInterruptedBy(
      (key) => key.endsWith('/document.json'),
      () =>
        testEnv.DB.prepare("UPDATE npm_organizations SET status = 'archived' WHERE scope = ?")
          .bind(scope)
          .run(),
    );
    const response = await stage(env, admin, packageName, '1.0.0');
    expect(state.interrupted).toBe(true);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
    expect(await countFor('npm_staged_versions', packageName)).toBe(0);
    expect(await remainingStagedObjects(state.keys)).toEqual([]);
  });
});

/**
 * Publishes `1.1.0` with `access: restricted` and returns the status and the visibility after it.
 */
async function publishRestricted(token: string, packageName: string) {
  const response = await fetchWithRegistryAuthRequired(testEnv, `/${packageName}`, {
    method: 'PUT',
    headers: headers(token),
    body: JSON.stringify({ ...publishDocument(packageName, '1.1.0'), access: 'restricted' }),
  });
  const row = await testEnv.DB.prepare('SELECT visibility FROM npm_packages WHERE name = ?')
    .bind(packageName)
    .first<{ visibility: string }>();
  return { status: response.status, visibility: row?.visibility };
}

describe('restricted access in a publish document', () => {
  it('is refused from a trusted publishing session on a public package', async () => {
    const admin = await seedToken(unique('restrict-admin'));
    const packageName = unique('restrict-ci');
    await put(admin, packageName, {
      ...publishDocument(packageName, '1.0.0'),
      access: 'public',
    });
    const session = await seedToken(unique('restrict-session'), {
      kind: 'oidc_session',
      scopes: [
        ['read', packageName],
        ['publish', packageName],
      ],
    });
    expect(await publishRestricted(session, packageName)).toEqual({
      status: 403,
      visibility: 'public',
    });
    expect((await publish(testEnv, session, packageName, '1.1.0')).status).toBe(200);
  });

  it('is applied for a member who manages the package', async () => {
    const admin = await seedToken(unique('restrict-owner-admin'));
    const packageName = unique('restrict-member');
    await put(admin, packageName, {
      ...publishDocument(packageName, '1.0.0'),
      access: 'public',
    });
    const member = await seedToken(unique('restrict-member'), {
      kind: 'automation',
      ownerRole: 'member',
      scopes: [
        ['read', packageName],
        ['publish', packageName],
        ['manage', packageName],
      ],
    });
    await seedPublishGrant(member, { packageName }, { role: 'owner' });
    expect(await publishRestricted(member, packageName)).toEqual({
      status: 200,
      visibility: 'private',
    });
  });
});

import type { JsonObject, JsonValue } from '@tarlane/npm';

import { hashTokenSecret, maskTokenSecret, tokenPrefixForSecret } from '@tarlane/credentials';
import { canonicalizeWorkloadClaims } from '@tarlane/trusted-publishing';
import { applyD1Migrations } from 'cloudflare:test';
import { Schema } from 'effect';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../env.ts';

import { testEnv } from '../../test/env.ts';
import { randomAlphanumeric, seedOidcWorkload, seedOidcWorkloadGrant } from '../../test/oidc.ts';
import { fetchWithRegistryAuthDisabled, seedRegistryTokenOwner } from '../../test/registry-auth.ts';

const audience = testEnv.OIDC_AUDIENCE;
const parseJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

type GrantedWorkloadRow = {
  grantId: string;
  workloadId: string;
  permission: string;
  allowPublish: number;
  allowStage: number;
  allowDistTag: number;
  subjectId: string;
  subjectOwnerId: string;
  origin: string;
  audience: string;
  name: string;
};

/**
 * GitHub trusted publisher configuration as `npm trust github` sends it.
 */
const githubConfig = {
  type: 'github',
  claims: {
    repository: 'acme/widgets',
    workflow_ref: { file: 'publish.yml' },
    environment: 'production',
  },
};

/**
 * GitHub configuration for a repository no other test uses, so workloads are not shared between
 * tests.
 */
function uniqueGithubConfig(name = 'widgets') {
  return {
    type: 'github',
    claims: {
      repository: `acme/${name}-${randomAlphanumeric(8).toLowerCase()}`,
      workflow_ref: { file: 'publish.yml' },
      environment: 'production',
    },
  };
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * Builds a CircleCI configuration with its own identity and the given number of contexts.
 */
function configWithContexts(count: number) {
  return {
    type: 'circleci',
    claims: {
      'oidc.circleci.com/org-id': crypto.randomUUID(),
      'oidc.circleci.com/project-id': crypto.randomUUID(),
      'oidc.circleci.com/pipeline-definition-id': crypto.randomUUID(),
      'oidc.circleci.com/context-ids': Array.from({ length: count }, () => crypto.randomUUID()),
      'oidc.circleci.com/vcs-origin': 'github.com/acme/widgets',
    },
  };
}

describe('trust routes', () => {
  it('adds, lists, and revokes trusted publishers as npm_trust workloads with publish grants', async () => {
    const githubApi = vi.fn<() => Promise<Response>>(async () =>
      Response.json({ id: 1234, owner: { id: 5678 } }),
    );
    vi.stubGlobal('fetch', githubApi);
    const token = await seedToken('trust-owner');
    const packageName = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const config = uniqueGithubConfig();
    const created = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([config]),
    });
    const createdBody = await created.json<Array<{ id: string }>>();
    const duplicate = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([config]),
    });
    const listed = await trustRequest(trustPath, token);
    const stored = await grantedWorkloads(packageName);
    const id = createdBody[0]?.id ?? '';
    const revoked = await trustRequest(`${trustPath}/${id}`, token, { method: 'DELETE' });
    const revokedAgain = await trustRequest(`${trustPath}/${id}`, token, { method: 'DELETE' });
    const afterRevoke = await trustRequest(trustPath, token);
    const workloadAfterRevoke = await workloadById(stored[0]?.workloadId ?? '');
    const readded = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([config]),
    });

    expect(created.status).toBe(200);
    expect(createdBody).toEqual([
      {
        id: expect.stringMatching(/^wg_[A-Za-z0-9]{21}$/),
        ...config,
        permissions: ['createPackage', 'createStagedPackage'],
      },
    ]);
    expect(githubApi).toHaveBeenCalledWith(
      `https://api.github.com/repos/${config.claims.repository}`,
      expect.anything(),
    );
    expect(duplicate.status).toBe(409);
    await expect(duplicate.json()).resolves.toMatchObject({ code: 'E_TRUST_EXISTS' });
    await expect(listed.json()).resolves.toEqual(createdBody);
    expect(stored).toEqual([
      {
        grantId: id,
        workloadId: expect.stringMatching(/^wl_/),
        permission: 'publish',
        allowPublish: 1,
        allowStage: 1,
        allowDistTag: 0,
        subjectId: '1234',
        subjectOwnerId: '5678',
        origin: 'npm_trust',
        audience,
        name: `GitHub ${config.claims.repository} · publish.yml · production`,
      },
    ]);
    await expect(auditEvents(stored[0]?.workloadId ?? '')).resolves.toEqual([
      'workload.create',
      'npm.workload_grant.create',
      'npm.workload_grant.delete',
      'workload.delete',
    ]);
    expect(revoked.status).toBe(204);
    expect(revokedAgain.status).toBe(404);
    await expect(afterRevoke.json()).resolves.toEqual([]);
    expect(workloadAfterRevoke).toBeNull();
    expect(readded.status).toBe(200);
    await expect(readded.json()).resolves.toEqual([
      { ...createdBody[0], id: expect.stringMatching(/^wg_/) },
    ]);
    expect(githubApi).toHaveBeenCalledTimes(3);
  });

  it('reuses an existing workload without resolving the repository and keeps dashboard workloads on revoke', async () => {
    const githubApi = vi.fn<() => Promise<Response>>(async () =>
      Response.json({ id: 901, owner: { id: 900 } }),
    );
    vi.stubGlobal('fetch', githubApi);
    const token = await seedToken('trust-reuse');
    const packageName = await seedPackage();
    const otherPackage = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const config = uniqueGithubConfig('dashboard');
    const workloadId = await seedOidcWorkload(testEnv, {
      provider: 'github',
      claims: canonicalGithubClaims(config.claims),
      subjectOwnerId: '900',
      subjectId: '901',
      audience,
      origin: 'dashboard',
    });
    await seedOidcWorkloadGrant(testEnv, {
      workloadId,
      packageName: otherPackage,
      permission: 'read',
    });

    const created = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([{ ...config, permissions: ['createStagedPackage'] }]),
    });
    const createdBody = await created.json<Array<{ id: string }>>();
    const stored = await grantedWorkloads(packageName);
    const revoked = await trustRequest(`${trustPath}/${createdBody[0]?.id ?? ''}`, token, {
      method: 'DELETE',
    });

    expect(created.status).toBe(200);
    // The current ids are resolved first and must equal the workload's pinned ids to reuse it.
    expect(githubApi).toHaveBeenCalledTimes(1);
    expect(stored).toMatchObject([
      { workloadId, allowPublish: 0, allowStage: 1, origin: 'dashboard' },
    ]);
    expect(revoked.status).toBe(204);
    await expect(workloadById(workloadId)).resolves.toMatchObject({ id: workloadId });
    await expect(grantedWorkloads(otherPackage)).resolves.toHaveLength(1);
  });

  it('upgrades a read grant to publish and revokes live sessions of the workload', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ id: 701, owner: { id: 700 } })),
    );
    const token = await seedToken('trust-upgrade');
    const packageName = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const config = uniqueGithubConfig('upgrade');
    const workloadId = await seedOidcWorkload(testEnv, {
      provider: 'github',
      claims: canonicalGithubClaims(config.claims),
      subjectOwnerId: '700',
      subjectId: '701',
      audience,
    });
    const readGrant = await seedOidcWorkloadGrant(testEnv, {
      workloadId,
      packageName,
      permission: 'read',
    });
    const sessionTokenId = await seedWorkloadSession(workloadId);

    const upgraded = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([{ ...config, permissions: ['createStagedPackage', 'manageDistTags'] }]),
    });
    const changed = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([{ ...config, permissions: ['createPackage'] }]),
    });
    const same = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([{ ...config, permissions: ['createPackage'] }]),
    });

    expect(upgraded.status).toBe(200);
    await expect(upgraded.json()).resolves.toEqual([
      { id: readGrant, ...config, permissions: ['createStagedPackage', 'manageDistTags'] },
    ]);
    expect(changed.status).toBe(200);
    expect(same.status).toBe(409);
    await expect(grantedWorkloads(packageName)).resolves.toMatchObject([
      {
        grantId: readGrant,
        permission: 'publish',
        allowPublish: 1,
        allowStage: 0,
        allowDistTag: 0,
      },
    ]);
    const revokedAt = await testEnv.DB.prepare(
      'SELECT revoked_at AS revokedAt FROM npm_tokens WHERE id = ?',
    )
      .bind(sessionTokenId)
      .first<{ revokedAt: number | null }>();
    expect(revokedAt?.revokedAt).toEqual(expect.any(Number));
    const update = await testEnv.DB.prepare(
      "SELECT payload_json AS payloadJson FROM audit_logs WHERE event_type = 'npm.workload_grant.update' AND artifact_name = ? ORDER BY created_at, rowid LIMIT 1",
    )
      .bind(packageName)
      .first<{ payloadJson: string }>();
    expect(parseJson(update?.payloadJson ?? '{}')).toMatchObject({
      grantId: readGrant,
      workloadId,
      via: 'npm_trust',
      actions: { allowPublish: false, allowStage: true, allowDistTag: true },
      previous: {
        permission: 'read',
        actions: { allowPublish: false, allowStage: false, allowDistTag: false },
      },
    });
  });

  it('refuses identities of disabled workloads and Vercel configurations', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ id: 1, owner: { id: 2 } })),
    );
    const token = await seedToken('trust-disabled');
    const packageName = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const config = uniqueGithubConfig('disabled');
    await seedOidcWorkload(testEnv, {
      provider: 'github',
      claims: canonicalGithubClaims(config.claims),
      subjectOwnerId: '2',
      subjectId: '1',
      audience,
      enabled: false,
    });

    const disabled = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([config]),
    });
    const vercel = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([
        {
          type: 'vercel',
          claims: { owner_id: 'team_acme', project_id: 'prj_acme', environments: ['production'] },
        },
      ]),
    });
    const withinRequest = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([githubConfig, githubConfig]),
    });

    expect(disabled.status).toBe(409);
    await expect(disabled.json()).resolves.toMatchObject({ code: 'E_TRUST_DISABLED' });
    expect(vercel.status).toBe(400);
    expect(withinRequest.status).toBe(409);
    await expect(grantedWorkloads(packageName)).resolves.toEqual([]);
  });

  it('caps gzipped trust configuration request bodies well below publish-sized limits', async () => {
    const token = await seedToken('trust-body-limit');
    const packageName = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const oversizedJson = JSON.stringify([
      {
        type: 'github',
        claims: { repository: `acme/${'a'.repeat(80 * 1024)}` },
      },
    ]);
    const compressed = new Uint8Array(
      await new Response(
        new Blob([oversizedJson]).stream().pipeThrough(new CompressionStream('gzip')),
      ).arrayBuffer(),
    );
    const response = await fetchWithRegistryAuthDisabled(testEnv, trustPath, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
      },
      body: compressed,
    });
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ code: 'E_PAYLOAD_TOO_LARGE' });
  });

  it('lists only direct publish grants and revokes migrated grants by their trusted publisher id', async () => {
    const token = await seedToken('trust-migrated');
    const packageName = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const legacyId = `tp_${randomAlphanumeric(21)}`;
    const migrated = await seedOidcWorkload(testEnv, {
      provider: 'github',
      claims: { repository: `acme/migrated-${randomAlphanumeric(6)}` },
      subjectOwnerId: '10',
      subjectId: '11',
      audience,
      origin: 'migration',
    });
    await seedOidcWorkloadGrant(testEnv, {
      id: legacyId,
      workloadId: migrated,
      packageName,
      allowDistTag: true,
    });
    const reader = await seedOidcWorkload(testEnv, {
      provider: 'github',
      claims: { repository: `acme/reader-${randomAlphanumeric(6)}` },
      subjectOwnerId: '10',
      subjectId: '12',
      audience,
    });
    await seedOidcWorkloadGrant(testEnv, { workloadId: reader, packageName, permission: 'read' });
    const disabled = await seedOidcWorkload(testEnv, {
      provider: 'github',
      claims: { repository: `acme/off-${randomAlphanumeric(6)}` },
      subjectOwnerId: '10',
      subjectId: '13',
      audience,
      enabled: false,
    });
    const disabledGrant = await seedOidcWorkloadGrant(testEnv, {
      workloadId: disabled,
      packageName,
    });

    const listed = await trustRequest(trustPath, token);
    const listedBody = await listed.json<Array<{ id: string; permissions: Array<string> }>>();
    const disabledRevoke = await trustRequest(`${trustPath}/${disabledGrant}`, token, {
      method: 'DELETE',
    });
    const revoked = await trustRequest(`${trustPath}/${encodeURIComponent(legacyId)}`, token, {
      method: 'DELETE',
    });

    expect(listedBody).toEqual([
      {
        id: legacyId,
        type: 'github',
        claims: { repository: expect.stringMatching(/^acme\/migrated-/) },
        permissions: ['createPackage', 'createStagedPackage', 'manageDistTags'],
      },
      {
        id: disabledGrant,
        type: 'github',
        claims: { repository: expect.stringMatching(/^acme\/off-/) },
        permissions: ['createPackage', 'createStagedPackage'],
      },
    ]);
    expect(disabledRevoke.status).toBe(204);
    expect(revoked.status).toBe(204);
    await expect(workloadById(migrated)).resolves.toBeNull();
    await expect(workloadById(disabled)).resolves.toMatchObject({ id: disabled });
    await expect(workloadById(reader)).resolves.toMatchObject({ id: reader });
    const deleted = await testEnv.DB.prepare(
      "SELECT payload_json AS payloadJson FROM audit_logs WHERE event_type = 'workload.delete' AND target_id = ?",
    )
      .bind(migrated)
      .first<{ payloadJson: string }>();
    expect(parseJson(deleted?.payloadJson ?? '{}')).toMatchObject({
      reason: 'last_grant_removed',
      origin: 'migration',
    });
  });

  it('reuses migrated CircleCI workloads whose context ids were stored unsorted', async () => {
    const providerApi = vi.fn<() => Promise<Response>>(async () => Response.json({}));
    vi.stubGlobal('fetch', providerApi);
    const token = await seedToken('trust-circleci-canonical');
    const packageName = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const orgId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const contexts = [crypto.randomUUID(), crypto.randomUUID()].toSorted((left, right) =>
      left.localeCompare(right),
    );
    const claims = {
      'oidc.circleci.com/org-id': orgId,
      'oidc.circleci.com/project-id': projectId,
      'oidc.circleci.com/pipeline-definition-id': crypto.randomUUID(),
      'oidc.circleci.com/vcs-origin': 'github.com/acme/widgets',
      'oidc.circleci.com/context-ids': contexts,
    };
    const migrated = await seedOidcWorkload(testEnv, {
      provider: 'circleci',
      claims: { ...claims, 'oidc.circleci.com/context-ids': contexts.toReversed() },
      subjectOwnerId: orgId,
      subjectId: projectId,
      audience,
      origin: 'migration',
    });

    const created = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([{ type: 'circleci', claims }]),
    });
    const workloadCount = await testEnv.DB.prepare(
      'SELECT count(*) AS count FROM workloads WHERE subject_id = ?',
    )
      .bind(projectId)
      .first<{ count: number }>();

    expect(created.status).toBe(200);
    expect(workloadCount?.count).toBe(1);
    await expect(grantedWorkloads(packageName)).resolves.toMatchObject([{ workloadId: migrated }]);
    expect(providerApi).not.toHaveBeenCalled();
  });

  it('rejects misspelled or unknown top-level fields instead of granting default permissions', async () => {
    const githubApi = vi.fn<() => Promise<Response>>(async () =>
      Response.json({ id: 1234, owner: { id: 5678 } }),
    );
    vi.stubGlobal('fetch', githubApi);
    const token = await seedToken('trust-strict');
    const packageName = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const config = uniqueGithubConfig('strict');
    const post = (body: unknown) =>
      trustRequest(trustPath, token, { method: 'POST', body: JSON.stringify(body) });
    const misspelled = await post([{ ...config, permisions: ['createStagedPackage'] }]);
    const unknownKey = await post([{ ...config, extra: true }]);
    const unknownClaim = await post([{ ...config, claims: { ...config.claims, branch: 'main' } }]);
    const nullPermissions = await post([{ ...config, permissions: null }]);
    const unknownPermission = await post([{ ...config, permissions: ['createPackage', 'nope'] }]);
    const invalidBodies = await Promise.all(
      [misspelled, unknownKey, unknownClaim, nullPermissions, unknownPermission].map(
        async (response) => {
          expect(response.status).toBe(400);
          return response.json();
        },
      ),
    );
    for (const body of invalidBodies) {
      expect(body).toMatchObject({ code: 'E_TRUST_INVALID' });
    }

    await expect(grantedWorkloads(packageName)).resolves.toEqual([]);
    expect(githubApi).not.toHaveBeenCalled();
    const accepted = await post([{ ...config, permissions: ['createStagedPackage'] }]);
    expect(accepted.status).toBe(200);
    await expect(accepted.json()).resolves.toMatchObject([
      { permissions: ['createStagedPackage'] },
    ]);
  });

  it('never reuses a workload pinned to the ids of a deleted and recreated repository', async () => {
    // The repository was recreated: the provider now answers with new ids.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ id: 3, owner: { id: 7 } })),
    );
    const token = await seedToken('trust-stale');
    const packageName = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const config = uniqueGithubConfig('stale');
    const staleWorkload = await seedOidcWorkload(testEnv, {
      provider: 'github',
      claims: canonicalGithubClaims(config.claims),
      subjectOwnerId: '7',
      subjectId: '2',
      audience,
      origin: 'dashboard',
    });

    const created = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([config]),
    });
    const stored = await grantedWorkloads(packageName);

    expect(created.status).toBe(200);
    expect(stored).toMatchObject([{ subjectId: '3', subjectOwnerId: '7', origin: 'npm_trust' }]);
    expect(stored[0]?.workloadId).not.toBe(staleWorkload);
    await expect(workloadById(staleWorkload)).resolves.toMatchObject({ id: staleWorkload });
  });

  it('rejects invalid configurations and unresolvable repositories', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('not found', { status: 404 })),
    );
    const token = await seedToken('trust-invalid');
    const packageName = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const notArray = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify(githubConfig),
    });
    const unknownProvider = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([{ type: 'circleci', claims: {} }]),
    });
    const unresolvable = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([uniqueGithubConfig()]),
    });
    const missingPackage = await trustRequest('/-/package/no-such-trust-package/trust', token);

    expect(notArray.status).toBe(400);
    expect(unknownProvider.status).toBe(400);
    expect(unresolvable.status).toBe(400);
    expect(missingPackage.status).toBe(404);
  });

  it('treats a redirected repository lookup as unresolvable and never follows it with the token', async () => {
    const requests: Array<{ url: string; redirect: string; authorization: string | null }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        // Building the workerd Request applies its option checks: `redirect: 'error'` is
        // rejected here as in fetch.
        const request = new Request(input, init);
        requests.push({
          url: request.url,
          redirect: request.redirect,
          authorization: request.headers.get('authorization'),
        });
        return new Response(null, {
          status: 301,
          headers: { Location: 'https://api.github.com/repositories/1' },
        });
      }),
    );
    const token = await seedToken('trust-redirect');
    const packageName = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const config = uniqueGithubConfig('moved');
    const response = await trustRequest(
      trustPath,
      token,
      { method: 'POST', body: JSON.stringify([config]) },
      {
        TRUSTED_PUBLISHING_GITHUB_TOKEN: 'ghp_placeholder',
      },
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'E_TRUST_INVALID' });
    expect(requests).toEqual([
      {
        url: `https://api.github.com/repos/${config.claims.repository}`,
        redirect: 'manual',
        authorization: 'Bearer ghp_placeholder',
      },
    ]);
    await expect(grantedWorkloads(packageName)).resolves.toEqual([]);
  });

  it('stores CircleCI configurations with explicit permissions without a provider lookup', async () => {
    const providerApi = vi.fn<() => Promise<Response>>(async () => Response.json({}));
    vi.stubGlobal('fetch', providerApi);
    const token = await seedToken('trust-circleci');
    const packageName = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const circleciConfig = {
      type: 'circleci',
      claims: {
        'oidc.circleci.com/org-id': '94b40e60-cfd5-486f-a04b-507abf27a83d',
        'oidc.circleci.com/project-id': 'ff4d0d0d-5033-48c5-81e6-7c14a4715837',
        'oidc.circleci.com/pipeline-definition-id': 'c959a6e7-5b83-4bc1-b46f-37bf13513490',
        'oidc.circleci.com/vcs-origin': 'github.com/acme/widgets',
      },
      permissions: ['manageDistTags', 'createStagedPackage'],
    };
    const created = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([circleciConfig]),
    });
    const stored = await grantedWorkloads(packageName);

    expect(created.status).toBe(200);
    await expect(created.json()).resolves.toEqual([
      {
        id: expect.any(String),
        ...circleciConfig,
        permissions: ['createStagedPackage', 'manageDistTags'],
      },
    ]);
    expect(stored).toMatchObject([
      {
        subjectId: 'ff4d0d0d-5033-48c5-81e6-7c14a4715837',
        subjectOwnerId: '94b40e60-cfd5-486f-a04b-507abf27a83d',
        allowPublish: 0,
        allowStage: 1,
        allowDistTag: 1,
        origin: 'npm_trust',
      },
    ]);
    expect(providerApi).not.toHaveBeenCalled();
  });

  it('rejects claims longer than a workload can store before writing anything', async () => {
    const token = await seedToken('trust-claims-length');
    const packageName = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const rejected = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([configWithContexts(1), configWithContexts(100)]),
    });
    expect(rejected.status).toBe(400);
    await expect(rejected.json()).resolves.toMatchObject({
      code: 'E_TRUST_INVALID',
      error: expect.stringContaining('at most 4000 characters'),
    });
    await expect(grantedWorkloads(packageName)).resolves.toEqual([]);

    const accepted = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([configWithContexts(90)]),
    });
    expect(accepted.status).toBe(200);
  });

  it('limits a package to ten trusted publishers', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ id: 1234, owner: { id: 5678 } })),
    );
    const token = await seedToken('trust-limit');
    const packageName = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const repository = `acme/limit-${randomAlphanumeric(8).toLowerCase()}`;
    const configs = Array.from({ length: 10 }, (_, index) => ({
      type: 'github',
      claims: { repository, environment: `env-${index}` },
    }));
    const firstGrant = (await grantedWorkloads(packageName))[0];

    const filled = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify(configs),
    });
    const overflow = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([uniqueGithubConfig('overflow')]),
    });
    const changeExisting = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([{ ...configs[0], permissions: ['manageDistTags'] }]),
    });

    expect(firstGrant).toBeUndefined();
    expect(filled.status).toBe(200);
    expect(overflow.status).toBe(400);
    // Changing the permissions of an existing publisher does not count as a new one.
    expect(changeExisting.status).toBe(200);
  });

  it('counts direct publish grants of disabled workloads toward the limit of ten', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ id: 1234, owner: { id: 5678 } })),
    );
    const token = await seedToken('trust-limit-disabled');
    const packageName = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    await Promise.all(
      Array.from({ length: 10 }, async (_, index) => {
        const workloadId = await seedOidcWorkload(testEnv, {
          provider: 'github',
          claims: { repository: `acme/disabled-${index}` },
          subjectOwnerId: `owner-${randomAlphanumeric(8)}`,
          subjectId: `repo-${randomAlphanumeric(8)}`,
          audience,
          enabled: false,
        });
        await seedOidcWorkloadGrant(testEnv, { workloadId, packageName, permission: 'publish' });
      }),
    );

    const overflow = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([uniqueGithubConfig('overflow')]),
    });
    expect(overflow.status).toBe(400);
    await expect(overflow.json()).resolves.toMatchObject({
      error: expect.stringContaining('including disabled workloads'),
    });
  });

  it('writes nothing when a later configuration of the request cannot be resolved', async () => {
    const good = uniqueGithubConfig('good');
    const bad = uniqueGithubConfig('missing');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith(bad.claims.repository)
          ? new Response('not found', { status: 404 })
          : Response.json({ id: 1, owner: { id: 2 } }),
      ),
    );
    const token = await seedToken('trust-atomic');
    const packageName = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const response = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([good, bad]),
    });
    expect(response.status).toBe(400);
    await expect(grantedWorkloads(packageName)).resolves.toEqual([]);
    const workloadCount = await testEnv.DB.prepare(
      'SELECT count(*) AS count FROM workloads WHERE claims_json LIKE ?',
    )
      .bind(`%${good.claims.repository}%`)
      .first<{ count: number }>();
    expect(workloadCount?.count).toBe(0);
  });

  it('answers a grant created concurrently with 409 E_TRUST_EXISTS', async () => {
    const reused = uniqueGithubConfig('reused');
    const added = uniqueGithubConfig('added');
    const packageName = await seedPackage();
    const reusedWorkload = await seedOidcWorkload(testEnv, {
      provider: 'github',
      claims: canonicalGithubClaims(reused.claims),
      subjectOwnerId: '2',
      subjectId: '1',
      audience,
    });
    // Another request grants the reused workload while this one resolves the new repository.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        await seedOidcWorkloadGrant(testEnv, {
          workloadId: reusedWorkload,
          packageName,
          permission: 'publish',
        });
        return Response.json({ id: 1, owner: { id: 2 } });
      }),
    );
    const token = await seedToken('trust-race');
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const response = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([reused, added]),
    });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: 'E_TRUST_EXISTS' });
  });

  it('reuses a workload another request created for the same identity between planning and writing', async () => {
    const config = uniqueGithubConfig('created-concurrently');
    const other = uniqueGithubConfig('created-alongside');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith(config.claims.repository)
          ? Response.json({ id: 91, owner: { id: 92 } })
          : Response.json({ id: 93, owner: { id: 94 } }),
      ),
    );
    const token = await seedToken('trust-workload-race');
    const packageName = await seedPackage();
    // The competing workload lands after planning (none existed) and right
    // before the write batch, whose workload insert then hits the unique index.
    let winner: string | null = null;
    const hooks = beforeBatches([
      async () => {
        winner = await seedOidcWorkload(testEnv, {
          provider: 'github',
          claims: canonicalGithubClaims(config.claims),
          subjectOwnerId: '92',
          subjectId: '91',
          audience,
        });
      },
    ]);
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const response = await trustRequest(trustPath, token, {
      method: 'POST',
      body: JSON.stringify([other, config]),
    });
    expect(hooks.remaining()).toBe(0);
    expect(response.status).toBe(200);
    const granted = await grantedWorkloads(packageName);
    expect(
      granted.map((grant) => grant.subjectId).toSorted((left, right) => left.localeCompare(right)),
    ).toEqual(['91', '93']);
    expect(granted.find((grant) => grant.subjectId === '91')?.workloadId).toBe(winner);
    const identityRows = await testEnv.DB.prepare(
      "SELECT count(*) AS count FROM workloads WHERE provider = 'github' AND subject_owner_id = '92' AND subject_id = '91'",
    ).first<{ count: number }>();
    expect(identityRows?.count).toBe(1);
  });

  it('creates a fresh grant when the grant being upgraded is revoked between planning and writing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ id: 721, owner: { id: 720 } })),
    );
    const token = await seedToken('trust-upgrade-deleted');
    const packageName = await seedPackage();
    const config = uniqueGithubConfig('upgrade-deleted');
    const workloadId = await seedConfigWorkload(config, '720', '721');
    const readGrant = await seedOidcWorkloadGrant(testEnv, {
      workloadId,
      packageName,
      permission: 'read',
    });
    const sessionTokenId = await seedWorkloadSession(workloadId);
    const hooks = beforeBatches([
      async () => {
        await testEnv.DB.prepare('DELETE FROM npm_workload_grants WHERE id = ?')
          .bind(readGrant)
          .run();
      },
    ]);
    const response = await trustRequest(
      `/-/package/${encodeURIComponent(packageName)}/trust`,
      token,
      {
        method: 'POST',
        body: JSON.stringify([{ ...config, permissions: ['createStagedPackage'] }]),
      },
    );

    expect(hooks.remaining()).toBe(0);
    expect(response.status).toBe(200);
    const body = await response.json<Array<{ id: string }>>();
    const granted = await grantedWorkloads(packageName);
    expect(granted).toMatchObject([
      { workloadId, permission: 'publish', allowPublish: 0, allowStage: 1 },
    ]);
    expect(body).toEqual([
      { id: granted[0]?.grantId, ...config, permissions: ['createStagedPackage'] },
    ]);
    expect(body[0]?.id).not.toBe(readGrant);
    // The aborted upgrade revoked nothing and recorded nothing.
    const session = await testEnv.DB.prepare(
      'SELECT revoked_at AS revokedAt FROM npm_tokens WHERE id = ?',
    )
      .bind(sessionTokenId)
      .first<{ revokedAt: number | null }>();
    expect(session?.revokedAt).toBeNull();
    await expect(auditEvents(workloadId)).resolves.toEqual(['npm.workload_grant.create']);
  });

  it('creates a new workload when the reused workload is deleted between planning and writing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ id: 731, owner: { id: 730 } })),
    );
    const token = await seedToken('trust-workload-deleted');
    const packageName = await seedPackage();
    const config = uniqueGithubConfig('workload-deleted');
    const workloadId = await seedConfigWorkload(config, '730', '731');
    const hooks = beforeBatches([
      async () => {
        await testEnv.DB.prepare('DELETE FROM workloads WHERE id = ?').bind(workloadId).run();
      },
    ]);
    const response = await trustRequest(
      `/-/package/${encodeURIComponent(packageName)}/trust`,
      token,
      { method: 'POST', body: JSON.stringify([config]) },
    );

    expect(hooks.remaining()).toBe(0);
    expect(response.status).toBe(200);
    const granted = await grantedWorkloads(packageName);
    expect(granted).toMatchObject([
      { permission: 'publish', subjectOwnerId: '730', subjectId: '731', origin: 'npm_trust' },
    ]);
    expect(granted[0]?.workloadId).not.toBe(workloadId);
    await expect(workloadById(workloadId)).resolves.toBeNull();
    await expect(auditEvents(workloadId)).resolves.toEqual([]);
  });

  it('answers 409 E_TRUST_CONFLICT when the grant is removed again during the re-plan', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ id: 741, owner: { id: 740 } })),
    );
    const token = await seedToken('trust-upgrade-deleted-twice');
    const packageName = await seedPackage();
    const config = uniqueGithubConfig('upgrade-deleted-twice');
    const workloadId = await seedConfigWorkload(config, '740', '741');
    const firstGrant = await seedOidcWorkloadGrant(testEnv, {
      workloadId,
      packageName,
      permission: 'read',
    });
    const secondGrant = `wg_${randomAlphanumeric(21)}`;
    const hooks = beforeBatches([
      // Another writer replaces the grant, then removes the replacement too.
      async () => {
        await testEnv.DB.prepare('DELETE FROM npm_workload_grants WHERE id = ?')
          .bind(firstGrant)
          .run();
        await seedOidcWorkloadGrant(testEnv, {
          id: secondGrant,
          workloadId,
          packageName,
          permission: 'read',
        });
      },
      async () => {
        await testEnv.DB.prepare('DELETE FROM npm_workload_grants WHERE id = ?')
          .bind(secondGrant)
          .run();
      },
    ]);
    const response = await trustRequest(
      `/-/package/${encodeURIComponent(packageName)}/trust`,
      token,
      { method: 'POST', body: JSON.stringify([config]) },
    );

    expect(hooks.remaining()).toBe(0);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: 'E_TRUST_CONFLICT' });
    await expect(grantedWorkloads(packageName)).resolves.toEqual([]);
    await expect(auditEvents(workloadId)).resolves.toEqual([]);
  });

  it('records the permission an upgrade actually replaced after a concurrent downgrade', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ id: 751, owner: { id: 750 } })),
    );
    const token = await seedToken('trust-upgrade-downgraded');
    const packageName = await seedPackage();
    const config = uniqueGithubConfig('upgrade-downgraded');
    const workloadId = await seedConfigWorkload(config, '750', '751');
    const grantId = await seedOidcWorkloadGrant(testEnv, {
      workloadId,
      packageName,
      permission: 'publish',
      allowPublish: true,
      allowStage: false,
    });
    const hooks = beforeBatches([
      async () => {
        await testEnv.DB.prepare(
          "UPDATE npm_workload_grants SET permission = 'read', allow_publish = 0, allow_stage = 0, allow_dist_tag = 0 WHERE id = ?",
        )
          .bind(grantId)
          .run();
      },
    ]);
    const response = await trustRequest(
      `/-/package/${encodeURIComponent(packageName)}/trust`,
      token,
      {
        method: 'POST',
        body: JSON.stringify([{ ...config, permissions: ['createStagedPackage'] }]),
      },
    );

    expect(hooks.remaining()).toBe(0);
    expect(response.status).toBe(200);
    const update = await testEnv.DB.prepare(
      "SELECT payload_json AS payloadJson FROM audit_logs WHERE event_type = 'npm.workload_grant.update' AND artifact_name = ?",
    )
      .bind(packageName)
      .all<{ payloadJson: string }>();
    expect(update.results.map((row) => parseJson(row.payloadJson))).toEqual([
      {
        grantId,
        workloadId,
        workloadName: `Workload ${workloadId}`,
        provider: 'github',
        packageName,
        organizationId: null,
        organizationScope: null,
        permission: 'publish',
        actions: { allowPublish: false, allowStage: true, allowDistTag: false },
        via: 'npm_trust',
        previous: {
          permission: 'read',
          actions: { allowPublish: false, allowStage: false, allowDistTag: false },
        },
      },
    ]);
  });

  it('lets only package owners and administrators create trusted publishers', async () => {
    const githubApi = vi.fn<() => Promise<Response>>(async () =>
      Response.json({ id: 1234, owner: { id: 5678 } }),
    );
    vi.stubGlobal('fetch', githubApi);
    const packageName = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const member = await seedToken('trust-member', { kind: 'automation', ownerRole: 'member' });
    const adminOwned = await seedToken('trust-admin-owned', { kind: 'automation' });
    await grantPublish(member, packageName);
    await grantPublish(adminOwned, packageName);

    const memberCreate = await trustRequest(trustPath, member, {
      method: 'POST',
      body: JSON.stringify([uniqueGithubConfig()]),
    });
    const memberList = await trustRequest(trustPath, member);
    const adminCreate = await trustRequest(trustPath, adminOwned, {
      method: 'POST',
      body: JSON.stringify([uniqueGithubConfig()]),
    });

    expect(memberCreate.status).toBe(403);
    await expect(memberCreate.json()).resolves.toMatchObject({
      reason: 'only package owners or administrators can create trusted publishers',
    });
    expect(githubApi).toHaveBeenCalledTimes(1);
    expect(memberList.status).toBe(200);
    expect(adminCreate.status).toBe(200);
  });

  it('lets maintainers list trusted publishers but only owners and administrators revoke them', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ id: 1234, owner: { id: 5678 } })),
    );
    const packageName = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const admin = await seedToken('trust-revoke-admin');
    const maintainer = await seedToken('trust-revoke-maintainer', {
      kind: 'automation',
      ownerRole: 'member',
    });
    const owner = await seedToken('trust-revoke-owner', {
      kind: 'automation',
      ownerRole: 'member',
    });
    await grantPublish(maintainer, packageName);
    await grantPublish(owner, packageName, 'owner');
    const created = await trustRequest(trustPath, admin, {
      method: 'POST',
      body: JSON.stringify([uniqueGithubConfig()]),
    });
    const id = (await created.json<Array<{ id: string }>>())[0]?.id ?? '';

    const listed = await trustRequest(trustPath, maintainer);
    const denied = await trustRequest(`${trustPath}/${id}`, maintainer, { method: 'DELETE' });
    const stillListed = await trustRequest(trustPath, admin);
    const revoked = await trustRequest(`${trustPath}/${id}`, owner, { method: 'DELETE' });

    expect(listed.status).toBe(200);
    expect(denied.status).toBe(403);
    await expect(denied.json()).resolves.toMatchObject({
      reason: 'only package owners or administrators can revoke trusted publishers',
    });
    await expect(stillListed.json()).resolves.toHaveLength(1);
    expect(revoked.status).toBe(204);
  });

  it('lets a member with an owner grant create trusted publishers and applies grant removal at once', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ id: 1234, owner: { id: 5678 } })),
    );
    const packageName = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const owner = await seedToken('trust-grant-owner', { kind: 'automation', ownerRole: 'member' });
    await grantPublish(owner, packageName, 'owner');

    const created = await trustRequest(trustPath, owner, {
      method: 'POST',
      body: JSON.stringify([uniqueGithubConfig()]),
    });
    await testEnv.DB.prepare(
      "DELETE FROM npm_publish_grants WHERE package_name = ? AND role = 'owner'",
    )
      .bind(packageName)
      .run();
    const afterRemoval = await trustRequest(trustPath, owner, {
      method: 'POST',
      body: JSON.stringify([uniqueGithubConfig()]),
    });

    expect(created.status).toBe(200);
    expect(afterRemoval.status).toBe(403);
  });

  it('sends the trimmed configured provider token and explains private repository failures', async () => {
    const providerApi = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
      async (_url, _init) => new Response('not found', { status: 404 }),
    );
    vi.stubGlobal('fetch', providerApi);
    const token = await seedToken('trust-provider-token');
    const packageName = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const gitlabConfig = {
      type: 'gitlab',
      claims: { project_path: 'acme/widgets', ci_config_ref_uri: 'ci.yml' },
    };

    const github = await trustRequest(
      trustPath,
      token,
      { method: 'POST', body: JSON.stringify([uniqueGithubConfig()]) },
      { TRUSTED_PUBLISHING_GITHUB_TOKEN: '  ghp_configured \n' },
    );
    const blank = await trustRequest(
      trustPath,
      token,
      { method: 'POST', body: JSON.stringify([uniqueGithubConfig()]) },
      { TRUSTED_PUBLISHING_GITHUB_TOKEN: '   ' },
    );
    const gitlab = await trustRequest(
      trustPath,
      token,
      { method: 'POST', body: JSON.stringify([gitlabConfig]) },
      { TRUSTED_PUBLISHING_GITLAB_TOKEN: ' glpat_configured ' },
    );

    expect(github.status).toBe(400);
    expect(JSON.stringify(await github.json())).toContain('TRUSTED_PUBLISHING_GITHUB_TOKEN');
    // The Effect HttpClient sends lowercase header names, so read them case-insensitively.
    const sentHeaders = (call: number) => new Headers(providerApi.mock.calls[call]?.[1]?.headers);
    expect(providerApi.mock.calls[0]?.[0]).toMatch(
      /^https:\/\/api\.github\.com\/repos\/acme\/widgets-/,
    );
    expect(sentHeaders(0).get('Authorization')).toBe('Bearer ghp_configured');
    expect(blank.status).toBe(400);
    expect(sentHeaders(1).get('Authorization')).toBeNull();
    expect(gitlab.status).toBe(400);
    expect(providerApi.mock.calls[2]?.[0]).toContain('gitlab.com');
    expect(sentHeaders(2).get('PRIVATE-TOKEN')).toBe('glpat_configured');
  });

  it('refuses tokens that cannot publish and trusted publishing sessions', async () => {
    const packageName = await seedPackage();
    const trustPath = `/-/package/${encodeURIComponent(packageName)}/trust`;
    const reader = await seedToken('trust-reader', { canPublish: 0 });
    const session = await seedToken('trust-session', { kind: 'oidc_session' });

    const anonymous = await fetchWithRegistryAuthDisabled(testEnv, trustPath);
    const readerList = await trustRequest(trustPath, reader);
    const sessionCreate = await trustRequest(trustPath, session, {
      method: 'POST',
      body: JSON.stringify([uniqueGithubConfig()]),
    });

    expect(anonymous.status).toBe(401);
    expect(readerList.status).toBe(403);
    expect(sessionCreate.status).toBe(403);
  });
});

/**
 * Sends an authenticated JSON request to a trust route.
 */
function trustRequest(
  path: string,
  token: string,
  init: RequestInit = {},
  overrides: Partial<Env> = {},
): Promise<Response> {
  return fetchWithRegistryAuthDisabled({ ...testEnv, ...overrides }, path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
}

/**
 * Seeds an unscoped registry token and returns its secret.
 */
async function seedToken(
  name: string,
  options: {
    kind?: 'admin' | 'automation' | 'oidc_session';
    ownerRole?: 'admin' | 'member';
    canPublish?: 0 | 1;
  } = {},
): Promise<string> {
  const id = crypto.randomUUID();
  const secret = `fnt_${id.replaceAll('-', '')}`;
  const tokenId = `token-${id}`;
  const ownerUserId = await seedRegistryTokenOwner(testEnv, tokenId, options.ownerRole);
  await testEnv.DB.prepare(
    `
      INSERT INTO npm_tokens (
        id, name, token_prefix, token_hash, token_mask, owner_user_id, kind, can_publish, expires_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
  )
    .bind(
      tokenId,
      name,
      tokenPrefixForSecret(secret),
      await hashTokenSecret(secret),
      maskTokenSecret(secret),
      ownerUserId,
      options.kind ?? 'admin',
      options.canPublish ?? 1,
      options.kind === 'oidc_session' ? Math.floor(Date.now() / 1000) + 900 : null,
    )
    .run();
  return secret;
}

/**
 * Grants a seeded token publish rights on one package.
 */
async function grantPublish(
  secret: string,
  packageName: string,
  role: 'maintainer' | 'owner' = 'maintainer',
): Promise<void> {
  const row = await testEnv.DB.prepare('SELECT id FROM npm_tokens WHERE token_hash = ?')
    .bind(await hashTokenSecret(secret))
    .first<{ id: string }>();
  await testEnv.DB.prepare(
    "INSERT INTO npm_token_scopes (token_id, entity, action, target) VALUES (?, 'package', 'publish', ?)",
  )
    .bind(row?.id ?? '', packageName)
    .run();
  // Tokens owned by members also need the owner's publish grant.
  await testEnv.DB.prepare(
    `INSERT INTO npm_publish_grants (id, user_id, package_name, role)
     SELECT ?, owner_user_id, ?, ? FROM npm_tokens WHERE id = ? AND owner_user_id IN (SELECT id FROM users WHERE role = 'member')`,
  )
    .bind(crypto.randomUUID(), packageName, role, row?.id ?? '')
    .run();
}

/**
 * Seeds a public package and returns its name.
 */
async function seedPackage(): Promise<string> {
  const packageName = `pkg-trust-${crypto.randomUUID()}`;
  await testEnv.DB.prepare(
    'INSERT INTO npm_packages (name, normalized_name, visibility) VALUES (?, ?, ?)',
  )
    .bind(packageName, packageName, 'public')
    .run();
  return packageName;
}

/**
 * Workloads granted on a package, with their grants, oldest grant first.
 */
async function grantedWorkloads(packageName: string) {
  const result = await testEnv.DB.prepare(
    `
      SELECT g.id AS grantId, g.workload_id AS workloadId, g.permission, g.allow_publish AS allowPublish,
        g.allow_stage AS allowStage, g.allow_dist_tag AS allowDistTag, w.subject_id AS subjectId,
        w.subject_owner_id AS subjectOwnerId, w.origin, w.audience, w.name
      FROM npm_workload_grants g JOIN workloads w ON w.id = g.workload_id
      WHERE g.package_name = ?
      ORDER BY g.created_at, g.id
    `,
  )
    .bind(packageName)
    .all<GrantedWorkloadRow>();
  return result.results;
}

/**
 * Loads a workload row, or null when it is gone.
 */
function workloadById(id: string) {
  return testEnv.DB.prepare('SELECT id, origin FROM workloads WHERE id = ?').bind(id).first();
}

/**
 * Event types of the audit rows about a workload and its grants, in order.
 */
async function auditEvents(workloadId: string): Promise<Array<string>> {
  const result = await testEnv.DB.prepare(
    `
      SELECT event_type AS eventType FROM audit_logs
      WHERE target_id = ? OR json_extract(payload_json, '$.workloadId') = ?
      ORDER BY created_at, rowid
    `,
  )
    .bind(workloadId, workloadId)
    .all<{ eventType: string }>();
  return result.results.map((row) => row.eventType);
}

/**
 * Seeds a live OIDC session token linked to a workload and returns its id.
 */
async function seedWorkloadSession(workloadId: string): Promise<string> {
  const tokenId = `tok_${randomAlphanumeric(21)}`;
  const expiresAt = Math.floor(Date.now() / 1000) + 900;
  await testEnv.DB.batch([
    testEnv.DB.prepare(
      `
        INSERT INTO npm_tokens (id, name, token_prefix, token_hash, token_mask, kind, can_publish, expires_at)
        VALUES (?, 'session', ?, ?, 'npm_****', 'oidc_session', 1, ?)
      `,
    ).bind(tokenId, `npm_${randomAlphanumeric(8)}`, randomAlphanumeric(43), expiresAt),
    testEnv.DB.prepare(
      `
        INSERT INTO npm_oidc_sessions (token_id, kind, provider, provider_subject_hash, repository, expires_at)
        VALUES (?, 'publish', 'github', 'sha256:test', 'acme/widgets', ?)
      `,
    ).bind(tokenId, expiresAt),
    testEnv.DB.prepare(
      'INSERT INTO npm_oidc_session_workloads (token_id, workload_id) VALUES (?, ?)',
    ).bind(tokenId, workloadId),
  ]);
  return tokenId;
}

/**
 * Converts a readonly Effect JSON value into the mutable JsonValue shape expected by fixture
 * seeders.
 */
function toJsonValue(value: Schema.Json): JsonValue {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => toJsonValue(item));
  }

  const result: { [key: string]: JsonValue } = {};
  for (const [key, entry] of Object.entries(value)) {
    result[key] = toJsonValue(entry);
  }

  return result;
}

/**
 * Canonicalizes GitHub workload claims into the JsonObject shape expected by `seedOidcWorkload`.
 */
function canonicalGithubClaims(
  claims: ReturnType<typeof uniqueGithubConfig>['claims'],
): JsonObject {
  const canonical = canonicalizeWorkloadClaims('github', claims)?.claims ?? {};
  const result: { [key: string]: JsonValue } = {};
  for (const [key, entry] of Object.entries(canonical)) {
    if (entry !== undefined) {
      result[key] = toJsonValue(entry);
    }
  }

  return result;
}

/**
 * Seeds a dashboard workload carrying a configuration's identity.
 */
function seedConfigWorkload(
  config: ReturnType<typeof uniqueGithubConfig>,
  subjectOwnerId: string,
  subjectId: string,
): Promise<string> {
  return seedOidcWorkload(testEnv, {
    provider: 'github',
    claims: canonicalGithubClaims(config.claims),
    subjectOwnerId,
    subjectId,
    audience,
  });
}

/**
 * Spies on D1 `batch` so the next hook (a competing writer) runs right before each write batch, in
 * order, while hooks remain.
 */
function beforeBatches(hooks: Array<() => Promise<void>>) {
  const queue = [...hooks];
  const originalBatch = testEnv.DB.batch.bind(testEnv.DB);
  vi.spyOn(testEnv.DB, 'batch').mockImplementation(async (statements) => {
    await queue.shift()?.();
    return originalBatch(statements);
  });
  return { remaining: () => queue.length };
}

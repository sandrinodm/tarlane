import { applyD1Migrations } from 'cloudflare:test';
import { Effect } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';

import type { OidcTestIssuer } from '../../test/oidc.ts';

import { exchangeOidcTokenForInstallToken } from '../../oidc/install-exchange.ts';
import { revokeWorkloadSessions } from '../../oidc/workloads.ts';
import { testEnv } from '../../test/env.ts';
import {
  get,
  headers,
  publishDocument,
  put,
  seedOrganization,
  seedToken,
} from '../../test/npm-fixtures.ts';
import {
  createOidcTestIssuer,
  mockOidcFetch,
  randomAlphanumeric,
  seedOidcWorkload,
  seedOidcWorkloadGrant,
  signOidcTestJwt,
} from '../../test/oidc.ts';
import {
  fetchWithRegistryAuthDisabled,
  fetchWithRegistryAuthRequired,
} from '../../test/registry-auth.ts';
import { runRegistry } from '../../test/run.ts';

const audience = testEnv.OIDC_AUDIENCE;

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

/**
 * Publishes a restricted package with a search keyword.
 */
async function publishRestricted(
  admin: string,
  packageName: string,
  keyword: string,
): Promise<void> {
  const base = publishDocument(packageName, '1.0.0');
  const versions = Object.fromEntries(
    Object.entries(base.versions).map(([version, manifest]) => [
      version,
      { ...manifest, keywords: [keyword] },
    ]),
  );
  const document = {
    ...base,
    access: 'restricted',
    keywords: [keyword],
    versions,
  };
  const response = await put(admin, packageName, document);
  expect(response.status).toBe(200);
}

/**
 * Exchanges a Vercel OIDC token for an install token.
 */
async function installToken(
  issuer: OidcTestIssuer,
  project: { ownerId: string; projectId: string },
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  const bearerToken = await signOidcTestJwt(issuer, {
    iss: issuer.issuer,
    sub: `owner:acme:project:web:environment:production:${crypto.randomUUID()}`,
    aud: audience,
    exp: nowSeconds + 3600,
    iat: nowSeconds - 5,
    owner_id: project.ownerId,
    project_id: project.projectId,
    environment: 'production',
  });
  const response = await runRegistry(
    testEnv,
    exchangeOidcTokenForInstallToken({
      bearerToken,
      nowSeconds,
      fetchJwks: mockOidcFetch(issuer),
    }).pipe(Effect.map((result) => result.token)),
  );
  return response;
}

describe('install token authorization', () => {
  it('reads granted packages and scopes only and cannot write', async () => {
    const admin = await seedToken('install-auth-admin');
    const keyword = `installauth${randomAlphanumeric(12).toLowerCase()}`;
    const grantedScope = `@grant-${randomAlphanumeric(8).toLowerCase()}`;
    const otherScope = `@other-${randomAlphanumeric(8).toLowerCase()}`;
    await seedOrganization(grantedScope);
    await seedOrganization(otherScope);
    const scoped = `${grantedScope}/lib`;
    const hidden = `${otherScope}/lib`;
    const direct = `pkg-install-auth-${crypto.randomUUID()}`;
    await Promise.all(
      [scoped, hidden, direct].map((name) => publishRestricted(admin, name, keyword)),
    );

    const project = {
      ownerId: `team_${randomAlphanumeric(12)}`,
      projectId: `prj_${randomAlphanumeric(12)}`,
    };
    const workloadId = await seedOidcWorkload(testEnv, {
      provider: 'vercel',
      claims: {
        owner_id: project.ownerId,
        project_id: project.projectId,
        environments: ['production'],
      },
      subjectOwnerId: project.ownerId,
      subjectId: project.projectId,
      audience,
    });
    await seedOidcWorkloadGrant(testEnv, {
      workloadId,
      organizationId: `org-${grantedScope.slice(1)}`,
      permission: 'read',
    });
    await seedOidcWorkloadGrant(testEnv, { workloadId, packageName: direct });
    const issuer = await createOidcTestIssuer('https://oidc.vercel.com/acme');
    const token = await installToken(issuer, project);
    const scopedRead = await get(token, `/${encodeURIComponent(scoped)}`);
    const directRead = await get(token, `/${encodeURIComponent(direct)}`);
    const hiddenRead = await get(token, `/${encodeURIComponent(hidden)}`);
    const search = await get(token, `/-/v1/search?text=${keyword}`);
    const names = (
      await search.json<{ objects: Array<{ package: { name: string } }> }>()
    ).objects.map((item) => item.package.name);

    expect(scopedRead.status).toBe(200);
    expect(directRead.status).toBe(200);
    expect(hiddenRead.status).toBe(404);
    expect(names.toSorted()).toEqual([direct, scoped].toSorted());

    const publish = await put(token, direct, publishDocument(direct, '1.1.0'));
    const stage = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/-/stage/package/${encodeURIComponent(direct)}`,
      {
        method: 'POST',
        headers: headers(token),
        body: JSON.stringify(publishDocument(direct, '1.1.0')),
      },
    );
    const distTag = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/-/package/${encodeURIComponent(direct)}/dist-tags/beta`,
      {
        method: 'PUT',
        headers: headers(token),
        body: JSON.stringify('1.0.0'),
      },
    );
    const access = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/-/package/${encodeURIComponent(direct)}/access`,
      {
        method: 'POST',
        headers: headers(token),
        body: JSON.stringify({ access: 'public' }),
      },
    );
    const trust = await get(token, `/-/package/${encodeURIComponent(direct)}/trust`);

    expect(publish.status).toBe(403);
    expect(stage.status).toBe(403);
    expect(distTag.status).toBe(403);
    expect(access.status).toBe(403);
    expect(trust.status).toBe(403);
  });

  it('stops working once the workload sessions are revoked or the token expires', async () => {
    const admin = await seedToken('install-auth-revoke-admin');
    const packageName = `pkg-install-revoke-${crypto.randomUUID()}`;
    await publishRestricted(admin, packageName, `kw${randomAlphanumeric(10).toLowerCase()}`);
    const project = {
      ownerId: `team_${randomAlphanumeric(12)}`,
      projectId: `prj_${randomAlphanumeric(12)}`,
    };
    const workloadId = await seedOidcWorkload(testEnv, {
      provider: 'vercel',
      claims: {
        owner_id: project.ownerId,
        project_id: project.projectId,
        environments: ['production'],
      },
      subjectOwnerId: project.ownerId,
      subjectId: project.projectId,
      audience,
    });
    await seedOidcWorkloadGrant(testEnv, { workloadId, packageName, permission: 'read' });
    const issuer = await createOidcTestIssuer('https://oidc.vercel.com/acme');
    const path = `/${encodeURIComponent(packageName)}`;

    const token = await installToken(issuer, project);
    const before = await fetchWithRegistryAuthRequired(testEnv, path, { headers: headers(token) });
    // The dashboard disables or deletes a workload together with this revocation.
    await testEnv.DB.prepare('UPDATE workloads SET enabled = 0 WHERE id = ?')
      .bind(workloadId)
      .run();
    await runRegistry(testEnv, revokeWorkloadSessions([workloadId]));
    const afterRevoke = await fetchWithRegistryAuthRequired(testEnv, path, {
      headers: headers(token),
    });

    await testEnv.DB.prepare('UPDATE workloads SET enabled = 1 WHERE id = ?')
      .bind(workloadId)
      .run();
    const expired = await installToken(issuer, project, Math.floor(Date.now() / 1000) - 3000);
    const afterExpiry = await fetchWithRegistryAuthRequired(testEnv, path, {
      headers: headers(expired),
    });

    expect(before.status).toBe(200);
    expect(afterRevoke.status).toBe(401);
    expect(afterExpiry.status).toBe(401);
  });
});

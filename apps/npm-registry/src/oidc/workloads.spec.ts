import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

import type { PersistOidcSessionInput } from './workloads.ts';

import { revokeTrustedPublisher } from '../packages/trust/index.ts';
import { testEnv } from '../test/env.ts';
import { randomAlphanumeric, seedOidcWorkload, seedOidcWorkloadGrant } from '../test/oidc.ts';
import { runRegistry, runRegistryFailure } from '../test/run.ts';
import {
  hasEnabledUnpinnedIssuerWorkload,
  persistOidcSession,
  WorkloadAuthorizationChanged,
} from './workloads.ts';

const now = 1_900_000_000;

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

/**
 * Seeds a package, a GitHub workload and a publish grant on the package.
 */
async function seedAuthorized(origin: 'dashboard' | 'npm_trust' = 'dashboard') {
  const packageName = `pkg-auth-${randomAlphanumeric(10).toLowerCase()}`;
  await testEnv.DB.prepare(
    'INSERT INTO npm_packages (name, normalized_name, scope, visibility) VALUES (?, ?, ?, ?)',
  )
    .bind(packageName, packageName, null, 'public')
    .run();
  const workloadId = await seedOidcWorkload(testEnv, {
    provider: 'github',
    claims: { repository: `acme/${packageName}` },
    subjectOwnerId: '1',
    subjectId: randomAlphanumeric(12),
    audience: 'aud',
    origin,
  });
  const grantId = await seedOidcWorkloadGrant(testEnv, { workloadId, packageName });
  return { packageName, workloadId, grantId };
}

/**
 * Reads the workload's authorization version, as an exchange does with its match.
 */
async function authVersion(workloadId: string): Promise<number> {
  const row = await testEnv.DB.prepare('SELECT auth_version AS v FROM workloads WHERE id = ?')
    .bind(workloadId)
    .first<{ v: number }>();
  return row?.v ?? -1;
}

/**
 * Persists a session the way an exchange does, with the version it read earlier.
 */
function persist(workloadId: string, version: number, requiredPackageName?: string) {
  const tokenId = `tok_${randomAlphanumeric(20)}`;
  const payload: PersistOidcSessionInput = {
    token: {
      id: tokenId,
      name: 'session',
      tokenPrefix: `p${randomAlphanumeric(8)}`,
      tokenHash: randomAlphanumeric(40),
      tokenMask: 'mask',
      kind: 'oidc_session',
      readonly: 0,
      canRead: 1,
      canPublish: 1,
      bypass2fa: 0,
      cidrWhitelistJson: '[]',
      expiresAt: now + 3600,
      createdAt: now,
      updatedAt: now,
    },
    scopes: [{ entity: 'package', action: 'read', target: requiredPackageName ?? 'x' }],
    session: {
      tokenId,
      kind: 'publish',
      provider: 'github',
      providerSubjectHash: 'hash',
      repository: 'acme/x',
      expiresAt: now + 3600,
      createdAt: now,
    },
    workloads: [{ id: workloadId, authVersion: version }],
    audit: {
      id: `evt_${randomAlphanumeric(20)}`,
      eventType: 'npm.oidc.exchange.success',
      actorType: 'oidc',
      targetType: 'artifact',
      createdAt: now,
    },
    now,
  };
  if (requiredPackageName !== undefined) {
    payload.requiredPackageName = requiredPackageName;
  }

  return { tokenId, effect: persistOidcSession(payload) };
}

/**
 * Number of rows the failed or successful persist left behind for a token.
 */
async function rowsFor(tokenId: string) {
  const count = async (sql: string) =>
    (await testEnv.DB.prepare(sql).bind(tokenId).first<{ n: number }>())?.n ?? -1;
  return {
    tokens: await count('SELECT count(*) AS n FROM npm_tokens WHERE id = ?'),
    scopes: await count('SELECT count(*) AS n FROM npm_token_scopes WHERE token_id = ?'),
    sessions: await count('SELECT count(*) AS n FROM npm_oidc_sessions WHERE token_id = ?'),
    links: await count('SELECT count(*) AS n FROM npm_oidc_session_workloads WHERE token_id = ?'),
  };
}

const nothing = { tokens: 0, scopes: 0, sessions: 0, links: 0 };

const reducers: Array<
  [string, (seed: Awaited<ReturnType<typeof seedAuthorized>>) => Promise<D1Result>]
> = [
  [
    'the workload is disabled',
    (s) =>
      testEnv.DB.prepare('UPDATE workloads SET enabled = 0 WHERE id = ?').bind(s.workloadId).run(),
  ],
  [
    'a grant is removed',
    (s) => testEnv.DB.prepare('DELETE FROM npm_workload_grants WHERE id = ?').bind(s.grantId).run(),
  ],
  [
    'a grant is reduced',
    (s) =>
      testEnv.DB.prepare(
        "UPDATE npm_workload_grants SET permission = 'read', allow_publish = 0, allow_stage = 0 WHERE id = ?",
      )
        .bind(s.grantId)
        .run(),
  ],
  [
    'the selectors are restricted',
    (s) =>
      testEnv.DB.prepare('UPDATE workloads SET claims_json = ? WHERE id = ?')
        .bind(JSON.stringify({ repository: 'acme/other', environment: 'production' }), s.workloadId)
        .run(),
  ],
  [
    'the workload is deleted',
    (s) => testEnv.DB.prepare('DELETE FROM workloads WHERE id = ?').bind(s.workloadId).run(),
  ],
  [
    'the package is deleted (grant cascade)',
    (s) => testEnv.DB.prepare('DELETE FROM npm_packages WHERE name = ?').bind(s.packageName).run(),
  ],
];

describe('persistOidcSession authorization guard', () => {
  it('persists a session while the authorization version is current', async () => {
    const seed = await seedAuthorized();
    const { tokenId, effect } = persist(seed.workloadId, await authVersion(seed.workloadId));
    await runRegistry(testEnv, effect);
    expect(await rowsFor(tokenId)).toEqual({ tokens: 1, scopes: 1, sessions: 1, links: 1 });
  });

  it('keeps the version stable across exchanges and renames', async () => {
    const seed = await seedAuthorized();
    const before = await authVersion(seed.workloadId);
    await testEnv.DB.prepare(
      "UPDATE workloads SET name = 'renamed', last_exchanged_at = 5 WHERE id = ?",
    )
      .bind(seed.workloadId)
      .run();
    expect(await authVersion(seed.workloadId)).toBe(before);
    await runRegistry(testEnv, persist(seed.workloadId, before).effect);
    expect(await authVersion(seed.workloadId)).toBe(before);
  });

  for (const [title, reduce] of reducers) {
    it(`mints nothing when ${title} after the exchange read its authorization`, async () => {
      const seed = await seedAuthorized();
      const version = await authVersion(seed.workloadId);
      await reduce(seed);
      const { tokenId, effect } = persist(seed.workloadId, version);
      const failure = await runRegistryFailure(testEnv, effect);
      expect(failure).toBeInstanceOf(WorkloadAuthorizationChanged);
      expect(await rowsFor(tokenId)).toEqual(nothing);
    });
  }

  it('mints nothing when an organization grant is archived after the read', async () => {
    const seed = await seedAuthorized();
    const orgId = `org_${randomAlphanumeric(10).toLowerCase()}`;
    await testEnv.DB.prepare(
      'INSERT INTO npm_organizations (id, slug, scope, display_name) VALUES (?, ?, ?, ?)',
    )
      .bind(orgId, orgId, `@${orgId}`, 'Org')
      .run();
    await seedOidcWorkloadGrant(testEnv, {
      workloadId: seed.workloadId,
      organizationId: orgId,
      permission: 'read',
    });
    const version = await authVersion(seed.workloadId);
    await testEnv.DB.prepare("UPDATE npm_organizations SET status = 'archived' WHERE id = ?")
      .bind(orgId)
      .run();
    const { tokenId, effect } = persist(seed.workloadId, version);
    expect(await runRegistryFailure(testEnv, effect)).toBeInstanceOf(WorkloadAuthorizationChanged);
    expect(await rowsFor(tokenId)).toEqual(nothing);
  });

  it('mints nothing when npm trust revoke removes the grant after the read', async () => {
    const seed = await seedAuthorized('npm_trust');
    const actorTokenId = `tok_${randomAlphanumeric(20)}`;
    await testEnv.DB.prepare(
      `
        INSERT INTO npm_tokens (
          id, name, token_prefix, token_hash, token_mask, kind,
          readonly, can_read, can_publish, bypass_2fa, cidr_whitelist_json,
          created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, 'oidc_session', 0, 1, 1, 0, '[]', ?, ?)
      `,
    )
      .bind(
        actorTokenId,
        'test',
        `p${randomAlphanumeric(8)}`,
        randomAlphanumeric(40),
        'mask',
        now,
        now,
      )
      .run();
    const version = await authVersion(seed.workloadId);
    await runRegistry(
      testEnv,
      revokeTrustedPublisher(seed.packageName, seed.grantId, {
        tokenId: actorTokenId,
        label: 'test',
        ipAddress: null,
        userAgent: null,
      }),
    );
    const { tokenId, effect } = persist(seed.workloadId, version);
    expect(await runRegistryFailure(testEnv, effect)).toBeInstanceOf(WorkloadAuthorizationChanged);
    expect(await rowsFor(tokenId)).toEqual(nothing);
  });

  it('sessions still persist after an unrelated expansion bumps nothing', async () => {
    const seed = await seedAuthorized();
    const version = await authVersion(seed.workloadId);
    const second = `pkg-extra-${randomAlphanumeric(8).toLowerCase()}`;
    await testEnv.DB.prepare(
      'INSERT INTO npm_packages (name, normalized_name, scope, visibility) VALUES (?, ?, ?, ?)',
    )
      .bind(second, second, null, 'public')
      .run();
    await seedOidcWorkloadGrant(testEnv, {
      workloadId: seed.workloadId,
      packageName: second,
      permission: 'read',
    });
    const { tokenId, effect } = persist(seed.workloadId, version);
    await runRegistry(testEnv, effect);
    expect((await rowsFor(tokenId)).tokens).toBe(1);
  });

  it('aborts publish session persistence when a scoped package is purged under an intact org grant', async () => {
    const orgId = `org_${randomAlphanumeric(10).toLowerCase()}`;
    const scope = `@${orgId}`;
    const packageName = `${scope}/pkg-${randomAlphanumeric(6).toLowerCase()}`;
    await testEnv.DB.prepare(
      'INSERT INTO npm_organizations (id, slug, scope, display_name) VALUES (?, ?, ?, ?)',
    )
      .bind(orgId, orgId, scope, 'Org')
      .run();
    await testEnv.DB.prepare(
      'INSERT INTO npm_packages (name, normalized_name, scope, visibility) VALUES (?, ?, ?, ?)',
    )
      .bind(packageName, packageName, scope, 'private')
      .run();
    const workloadId = await seedOidcWorkload(testEnv, {
      provider: 'github',
      claims: { repository: `acme/${orgId}` },
      subjectOwnerId: '1',
      subjectId: randomAlphanumeric(12),
      audience: 'aud',
    });
    await seedOidcWorkloadGrant(testEnv, {
      workloadId,
      organizationId: orgId,
      permission: 'publish',
    });

    const version = await authVersion(workloadId);
    // Simulate concurrent package purge: npm_packages row is deleted while org grant stays intact
    // and workloads.auth_version does NOT bump.
    await testEnv.DB.prepare('DELETE FROM npm_packages WHERE name = ?').bind(packageName).run();
    expect(await authVersion(workloadId)).toBe(version);

    const { tokenId, effect } = persist(workloadId, version, packageName);
    expect(await runRegistryFailure(testEnv, effect)).toBeInstanceOf(WorkloadAuthorizationChanged);
    expect(await rowsFor(tokenId)).toEqual(nothing);
  });
});

describe('hasEnabledUnpinnedIssuerWorkload', () => {
  it('gates CircleCI discovery on an enabled workload for the issuer organization UUID', async () => {
    const unknownOrg = crypto.randomUUID();
    const configuredOrg = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const pipelineId = crypto.randomUUID();

    expect(
      await runRegistry(
        testEnv,
        hasEnabledUnpinnedIssuerWorkload('circleci', `https://oidc.circleci.com/org/${unknownOrg}`),
      ),
    ).toBe(false);

    const workloadId = await seedOidcWorkload(testEnv, {
      provider: 'circleci',
      claims: {
        'oidc.circleci.com/org-id': configuredOrg,
        'oidc.circleci.com/project-id': projectId,
        'oidc.circleci.com/pipeline-definition-id': pipelineId,
        'oidc.circleci.com/vcs-origin': 'github.com/acme/repo',
      },
      subjectOwnerId: configuredOrg,
      subjectId: projectId,
      audience: 'aud',
    });

    expect(
      await runRegistry(
        testEnv,
        hasEnabledUnpinnedIssuerWorkload(
          'circleci',
          `https://oidc.circleci.com/org/${configuredOrg}`,
        ),
      ),
    ).toBe(true);

    await testEnv.DB.prepare('UPDATE workloads SET enabled = 0 WHERE id = ?')
      .bind(workloadId)
      .run();
    expect(
      await runRegistry(
        testEnv,
        hasEnabledUnpinnedIssuerWorkload(
          'circleci',
          `https://oidc.circleci.com/org/${configuredOrg}`,
        ),
      ),
    ).toBe(false);
  });
});

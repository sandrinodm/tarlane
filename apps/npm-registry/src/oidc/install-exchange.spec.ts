import { hashTokenSecret, tokenPrefixForSecret } from '@tarlane/credentials';
import { Hashing } from '@tarlane/crypto';
import { Database, makeDatabase } from '@tarlane/db/d1';
import { testClient } from '@tarlane/db/test/client';
import { applyD1Migrations } from 'cloudflare:test';
import { Effect, Layer, Schema } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';

import type { Env } from '../env.ts';
import type { OidcTestIssuer } from '../test/oidc.ts';

import { testEnv } from '../test/env.ts';
import {
  createOidcTestIssuer,
  mockOidcFetch,
  randomAlphanumeric,
  seedOidcWorkload,
  seedOidcWorkloadGrant,
  signOidcTestJwt,
} from '../test/oidc.ts';
import { runRegistry } from '../test/run.ts';
import { exchangeOidcTokenForPackageToken } from './exchange.ts';
import { exchangeOidcTokenForInstallToken, MAX_INSTALL_SCOPE_ROWS } from './install-exchange.ts';
import { consumeOidcReplayNonce } from './replay.ts';
import { hashOidcSubject } from './subjects.ts';
import { revokeWorkloadSessions } from './workloads.ts';

type ClaimMap = { readonly [key: string]: Schema.Json | undefined };

const decodeJsonRecord = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const audience = testEnv.OIDC_AUDIENCE;
const now = 1_900_000_000;

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

/**
 * Runs an install exchange and reports the outcome as data.
 */
function installOutcome(
  input: Parameters<typeof exchangeOidcTokenForInstallToken>[0],
  environment: Env = testEnv,
) {
  return runRegistry(
    environment,
    exchangeOidcTokenForInstallToken(input).pipe(
      Effect.map((response) => ({ ok: true as const, response })),
      Effect.catchTag('OidcExchangeError', (error) =>
        Effect.succeed({ ok: false as const, status: error.status, message: error.message }),
      ),
    ),
  );
}

/**
 * Runs an install exchange that must succeed and returns the minted token row.
 */
async function mintInstallToken(input: Parameters<typeof exchangeOidcTokenForInstallToken>[0]) {
  const outcome = await installOutcome(input);
  if (!outcome.ok) {
    throw new Error(`install exchange failed: ${outcome.message}`);
  }

  const token = await tokenForSecret(outcome.response.token);
  if (token === null) {
    throw new Error('minted token not found');
  }

  return { response: outcome.response, token };
}

/**
 * A Vercel project with unique ids.
 */
function vercelProject() {
  return { ownerId: `team_${randomAlphanumeric(16)}`, projectId: `prj_${randomAlphanumeric(16)}` };
}

/**
 * Seeds a Vercel workload for a project.
 */
function seedVercelWorkload(
  project: ReturnType<typeof vercelProject>,
  claims: ClaimMap = { environments: ['preview', 'production'] },
  options: { readTokenTtlSeconds?: number; enabled?: boolean; name?: string } = {},
): Promise<string> {
  return seedOidcWorkload(testEnv, {
    provider: 'vercel',
    claims: { owner_id: project.ownerId, project_id: project.projectId, ...claims },
    subjectOwnerId: project.ownerId,
    subjectId: project.projectId,
    audience,
    ...options,
  });
}

/**
 * Signs a Vercel OIDC token for a project and returns it with its subject.
 */
async function vercelToken(
  issuer: OidcTestIssuer,
  project: ReturnType<typeof vercelProject>,
  overrides: ClaimMap = {},
): Promise<{ bearerToken: string; subject: string }> {
  const subject = `owner:acme:project:web:environment:production:${crypto.randomUUID()}`;
  const bearerToken = await signOidcTestJwt(issuer, {
    iss: issuer.issuer,
    sub: subject,
    aud: audience,
    exp: now + 3600,
    iat: now - 10,
    owner: 'acme',
    owner_id: project.ownerId,
    project: 'web',
    project_id: project.projectId,
    environment: 'production',
    ...overrides,
  });
  return { bearerToken, subject };
}

/**
 * Seeds a package and returns its name.
 */
async function seedPackageRow(
  name = `pkg-install-${crypto.randomUUID()}`,
  visibility = 'private',
): Promise<string> {
  const scope = name.startsWith('@') ? name.split('/')[0] : null;
  await testEnv.DB.prepare(
    'INSERT INTO npm_packages (name, normalized_name, scope, visibility) VALUES (?, ?, ?, ?)',
  )
    .bind(name, name.toLowerCase(), scope, visibility)
    .run();
  return name;
}

/**
 * Seeds an organization and returns its id and scope.
 */
async function seedOrganizationRow(status: 'active' | 'archived' = 'active') {
  const slug = `inst-${randomAlphanumeric(10).toLowerCase()}`;
  const id = `org_${randomAlphanumeric(21)}`;
  await testEnv.DB.prepare(
    'INSERT INTO npm_organizations (id, slug, scope, display_name, status) VALUES (?, ?, ?, ?, ?)',
  )
    .bind(id, slug, `@${slug}`, slug, status)
    .run();
  return { id, scope: `@${slug}` };
}

/**
 * Looks up a token row by its raw secret.
 */
async function tokenForSecret(secret: string) {
  return testEnv.DB.prepare(
    `
      SELECT id, name, kind, readonly, can_read AS canRead, can_publish AS canPublish, expires_at AS expiresAt,
        revoked_at AS revokedAt
      FROM npm_tokens WHERE token_prefix = ? AND token_hash = ?
    `,
  )
    .bind(tokenPrefixForSecret(secret), await hashTokenSecret(secret))
    .first<{
      id: string;
      name: string;
      kind: string;
      readonly: number;
      canRead: number;
      canPublish: number;
      expiresAt: number;
      revokedAt: number | null;
    }>();
}

/**
 * Scope rows of a token, sorted.
 */
async function scopesForToken(tokenId: string) {
  const result = await testEnv.DB.prepare(
    'SELECT entity, action, target FROM npm_token_scopes WHERE token_id = ? ORDER BY entity, target, action',
  )
    .bind(tokenId)
    .all<{ entity: string; action: string; target: string }>();
  return result.results;
}

/**
 * Session row of a token.
 */
async function sessionForToken(tokenId: string) {
  return testEnv.DB.prepare(
    `
      SELECT kind, provider, repository, environment, client_metadata_json AS clientMetadataJson, expires_at AS expiresAt
      FROM npm_oidc_sessions WHERE token_id = ?
    `,
  )
    .bind(tokenId)
    .first();
}

/**
 * Workloads linked to a token's session, sorted.
 */
async function linkedWorkloads(tokenId: string): Promise<Array<string>> {
  const result = await testEnv.DB.prepare(
    'SELECT workload_id AS workloadId FROM npm_oidc_session_workloads WHERE token_id = ? ORDER BY workload_id',
  )
    .bind(tokenId)
    .all<{ workloadId: string }>();
  return result.results.map((row) => row.workloadId);
}

/**
 * Latest install exchange audit row for a subject.
 */
async function installAudit(subject: string, outcome: 'success' | 'failure') {
  const row = await testEnv.DB.prepare(
    `
      SELECT event_type AS eventType, actor_type AS actorType, actor_label AS actorLabel, target_type AS targetType,
        target_id AS targetId, payload_json AS payloadJson
      FROM audit_logs WHERE event_type = ? AND actor_label = ? ORDER BY created_at DESC, id DESC LIMIT 1
    `,
  )
    .bind(
      `npm.oidc.install_exchange.${outcome}`,
      await runRegistry(testEnv, hashOidcSubject(subject)),
    )
    .first<{
      eventType: string;
      actorType: string;
      actorLabel: string;
      targetType: string;
      targetId: string | null;
      payloadJson: string;
    }>();
  return row === null ? null : { ...row, payload: decodeJsonRecord(row.payloadJson) };
}

/**
 * Database service that runs `beforePersist` right before the OIDC session batch, as a concurrent
 * dashboard or `npm trust` change would.
 */
function databaseRunningBeforePersist(binding: D1Database, beforePersist: () => Promise<D1Result>) {
  const inner = makeDatabase(testClient(binding), binding);
  return Layer.succeed(
    Database,
    Database.of({
      ...inner,
      query: (operation, run) =>
        operation === 'oidcSessions.persist'
          ? Effect.promise(beforePersist).pipe(Effect.andThen(inner.query(operation, run)))
          : inner.query(operation, run),
    }),
  );
}

/**
 * D1 binding that records how many parameters each statement binds.
 */
function parameterCountingDb(db: D1Database, counts: Array<number>): D1Database {
  const originals = new WeakMap<object, D1PreparedStatement>();
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, property) {
        if (property === 'bind') {
          return (...values: Array<unknown>) => {
            counts.push(values.length);
            return target.bind(...values);
          };
        }

        if (property === 'first') {
          return target.first.bind(target);
        }

        if (property === 'run') {
          return target.run.bind(target);
        }

        if (property === 'all') {
          return target.all.bind(target);
        }

        if (property === 'raw') {
          return target.raw.bind(target);
        }

        return undefined;
      },
    });
    originals.set(proxy, statement);
    return proxy;
  };
  return new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') {
        return (query: string) => wrap(target.prepare(query));
      }

      if (property === 'batch') {
        return (statements: Array<D1PreparedStatement>) =>
          target.batch(statements.map((statement) => originals.get(statement) ?? statement));
      }

      if (property === 'exec') {
        return target.exec.bind(target);
      }

      if (property === 'withSession') {
        return target.withSession.bind(target);
      }

      return undefined;
    },
  });
}

describe('OIDC install exchange', () => {
  it('mints a read-only token from a Vercel team issuer covering package and organization grants', async () => {
    const issuer = await createOidcTestIssuer('https://oidc.vercel.com/acme', 'RS256');
    const project = vercelProject();
    const workloadId = await seedVercelWorkload(project, undefined, { name: 'Vercel acme/web' });
    const packageName = await seedPackageRow();
    const organization = await seedOrganizationRow();
    await seedOidcWorkloadGrant(testEnv, { workloadId, packageName, permission: 'read' });
    await seedOidcWorkloadGrant(testEnv, {
      workloadId,
      organizationId: organization.id,
      permission: 'read',
    });
    const { bearerToken, subject } = await vercelToken(issuer, project);
    const { response, token } = await mintInstallToken({
      bearerToken,
      nowSeconds: now,
      fetchJwks: mockOidcFetch(issuer),
      clientMetadata: { deploymentId: 'dpl_123', gitSha: 'abc123' },
    });
    expect(response).toEqual({
      token_type: 'oidc_install',
      token: expect.stringMatching(/^npm_[A-Za-z0-9_-]+$/),
      created: new Date(now * 1000).toISOString(),
      expires: new Date((now + 1800) * 1000).toISOString(),
      registry: 'https://npm.tarlane.example.com/',
    });
    expect(token).toMatchObject({
      name: 'OIDC install session for Vercel acme/web',
      kind: 'oidc_session',
      readonly: 1,
      canRead: 1,
      canPublish: 0,
      expiresAt: now + 1800,
      revokedAt: null,
    });
    await expect(scopesForToken(token.id)).resolves.toEqual([
      { entity: 'package', action: 'read', target: packageName },
      { entity: 'scope', action: 'read', target: organization.scope },
    ]);
    await expect(sessionForToken(token.id)).resolves.toEqual({
      kind: 'install',
      provider: 'vercel',
      repository: 'acme/web',
      environment: 'production',
      clientMetadataJson: '{"deploymentId":"dpl_123","gitSha":"abc123"}',
      expiresAt: now + 1800,
    });
    await expect(linkedWorkloads(token.id)).resolves.toEqual([workloadId]);
    const lastExchanged = await testEnv.DB.prepare(
      'SELECT last_exchanged_at AS value FROM workloads WHERE id = ?',
    )
      .bind(workloadId)
      .first<{ value: number }>();
    expect(lastExchanged?.value).toBe(now);

    const audit = await installAudit(subject, 'success');
    expect(audit).toMatchObject({
      actorType: 'oidc',
      targetType: 'workload',
      targetId: workloadId,
    });
    expect(audit?.payload).toEqual({
      provider: 'vercel',
      issuer: 'https://oidc.vercel.com/acme',
      subjectHash: audit?.actorLabel,
      workloadIds: [workloadId],
      packageCount: 1,
      scopeCount: 1,
      environment: 'production',
      hasJti: false,
      clientReported: { deploymentId: 'dpl_123', gitSha: 'abc123' },
    });
    expect(audit?.payloadJson).not.toContain(bearerToken);
    expect(audit?.payloadJson).not.toContain(subject);
  });

  it('accepts the global Vercel issuer', async () => {
    const issuer = await createOidcTestIssuer('https://oidc.vercel.com');
    const project = vercelProject();
    const workloadId = await seedVercelWorkload(project);
    await seedOidcWorkloadGrant(testEnv, {
      workloadId,
      packageName: await seedPackageRow(),
      permission: 'read',
    });

    const outcome = await installOutcome({
      ...(await vercelToken(issuer, project)),
      nowSeconds: now,
      fetchJwks: mockOidcFetch(issuer),
    });
    expect(outcome).toMatchObject({ ok: true, response: { token_type: 'oidc_install' } });
  });

  it('refuses Vercel tokens with the default audience, another project, or a disallowed environment', async () => {
    const issuer = await createOidcTestIssuer('https://oidc.vercel.com/acme');
    const project = vercelProject();
    const workloadId = await seedVercelWorkload(project);
    await seedOidcWorkloadGrant(testEnv, {
      workloadId,
      packageName: await seedPackageRow(),
      permission: 'read',
    });
    const fetchJwks = mockOidcFetch(issuer);
    const cases: Array<[ClaimMap, string | null]> = [
      [{ project_id: `prj_${randomAlphanumeric(12)}` }, 'no_matching_workload'],
      [{ owner_id: `team_${randomAlphanumeric(12)}` }, 'no_matching_workload'],
      [{ environment: 'development' }, 'no_matching_workload'],
    ];
    /**
     * Expects one token to be refused, with the given reason in its audit row.
     */
    const expectRefused = async ([overrides, reason]: [ClaimMap, string | null]) => {
      const { bearerToken, subject } = await vercelToken(issuer, project, overrides);
      await expect(installOutcome({ bearerToken, nowSeconds: now, fetchJwks })).resolves.toEqual({
        ok: false,
        status: 401,
        message: 'OIDC token exchange error - unauthorized',
      });
      const audit = await installAudit(subject, 'failure');
      expect(audit === null ? null : { reason: audit.payload.reason }).toEqual(
        reason === null ? null : { reason },
      );
    };
    // In this order: only the first of two refusals for the same reason is audited.
    await expectRefused([
      { aud: [audience, 'https://vercel.com/acme'] },
      'vercel_default_audience',
    ]);
    await expectRefused([{ aud: [audience, 'https://vercel.com'] }, null]);
    await Promise.all(cases.map(expectRefused));
  });

  it('only logs tokens rejected before signature verification, without an audit row', async () => {
    const issuer = await createOidcTestIssuer('https://oidc.vercel.com/acme');
    const project = vercelProject();
    const fetchJwks = mockOidcFetch(issuer);
    const rejected = [
      // Default Vercel audience only: no Tarlane audience at all.
      await vercelToken(issuer, project, { aud: 'https://vercel.com/acme' }),
      await vercelToken(issuer, project, { aud: 'npm:other.example.com' }),
      await vercelToken(issuer, project, { exp: now - 600 }),
    ];
    await Promise.all(
      rejected.map(async ({ bearerToken, subject }) => {
        await expect(
          installOutcome({ bearerToken, nowSeconds: now, fetchJwks }),
        ).resolves.toMatchObject({
          ok: false,
          status: 401,
        });
        expect(await installAudit(subject, 'failure')).toBeNull();
      }),
    );

    await expect(
      installOutcome({ bearerToken: 'not-a-jwt', nowSeconds: now, fetchJwks }),
    ).resolves.toMatchObject({
      ok: false,
      status: 401,
    });
    const count = await testEnv.DB.prepare(
      "SELECT count(*) AS count FROM audit_logs WHERE event_type = 'npm.oidc.install_exchange.failure' AND json_extract(payload_json, '$.issuer') IS NULL",
    ).first<{ count: number }>();
    expect(count?.count).toBe(0);
  });

  it('matches Vercel custom environments by id', async () => {
    const issuer = await createOidcTestIssuer('https://oidc.vercel.com/acme');
    const project = vercelProject();
    const workloadId = await seedVercelWorkload(project, {
      environments: [],
      custom_environment_ids: ['env_staging1'],
    });
    await seedOidcWorkloadGrant(testEnv, {
      workloadId,
      packageName: await seedPackageRow(),
      permission: 'read',
    });
    const fetchJwks = mockOidcFetch(issuer);
    const staging = await installOutcome({
      ...(await vercelToken(issuer, project, {
        environment: 'preview',
        custom_environment_id: 'env_staging1',
      })),
      nowSeconds: now,
      fetchJwks,
    });
    const other = await installOutcome({
      ...(await vercelToken(issuer, project, {
        environment: 'preview',
        custom_environment_id: 'env_other1',
      })),
      nowSeconds: now,
      fetchJwks,
    });
    const production = await installOutcome({
      ...(await vercelToken(issuer, project)),
      nowSeconds: now,
      fetchJwks,
    });

    expect(staging).toMatchObject({ ok: true });
    expect(other).toMatchObject({ ok: false, status: 401 });
    expect(production).toMatchObject({ ok: false, status: 401 });
  });

  it('mints install tokens for GitHub, GitLab, and CircleCI repository workloads', async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const repository = `repo-${crypto.randomUUID()}`;
    const github = await createOidcTestIssuer('https://token.actions.githubusercontent.com');
    const githubWorkload = await seedOidcWorkload(testEnv, {
      provider: 'github',
      claims: { repository: 'acme/widgets' },
      subjectOwnerId: owner,
      subjectId: repository,
      audience,
    });
    await seedOidcWorkloadGrant(testEnv, {
      workloadId: githubWorkload,
      packageName: await seedPackageRow(),
    });

    const gitlab = await createOidcTestIssuer('https://gitlab.com');
    const gitlabWorkload = await seedOidcWorkload(testEnv, {
      provider: 'gitlab',
      claims: { project_path: 'acme/widgets' },
      subjectOwnerId: owner,
      subjectId: repository,
      audience,
    });
    await seedOidcWorkloadGrant(testEnv, {
      workloadId: gitlabWorkload,
      packageName: await seedPackageRow(),
      permission: 'read',
    });

    const orgId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const pipelineDefinitionId = crypto.randomUUID();
    const circleci = await createOidcTestIssuer(`https://oidc.circleci.com/org/${orgId}`);
    const circleciWorkload = await seedOidcWorkload(testEnv, {
      provider: 'circleci',
      claims: {
        'oidc.circleci.com/org-id': orgId,
        'oidc.circleci.com/project-id': projectId,
        'oidc.circleci.com/pipeline-definition-id': pipelineDefinitionId,
        'oidc.circleci.com/vcs-origin': 'github.com/acme/widgets',
      },
      subjectOwnerId: orgId,
      subjectId: projectId,
      audience,
    });
    await seedOidcWorkloadGrant(testEnv, {
      workloadId: circleciWorkload,
      packageName: await seedPackageRow(),
      permission: 'read',
    });

    const tokens = [
      [
        github,
        {
          iss: github.issuer,
          sub: 'repo:acme/widgets:ref:refs/heads/main',
          jti: crypto.randomUUID(),
          repository: 'acme/widgets',
          repository_owner_id: owner,
          repository_id: repository,
        },
      ],
      [
        gitlab,
        {
          iss: gitlab.issuer,
          sub: 'project_path:acme/widgets:ref_type:branch:ref:main',
          jti: crypto.randomUUID(),
          project_path: 'acme/widgets',
          namespace_id: owner,
          project_id: repository,
        },
      ],
      [
        circleci,
        {
          iss: circleci.issuer,
          sub: `org/${orgId}/project/${projectId}/user/test`,
          'oidc.circleci.com/org-id': orgId,
          'oidc.circleci.com/project-id': projectId,
          'oidc.circleci.com/pipeline-definition-id': pipelineDefinitionId,
          'oidc.circleci.com/vcs-origin': 'github.com/acme/widgets',
        },
      ],
    ] as const;
    const linked: Array<Array<string>> = await Promise.all(
      tokens.map(async ([issuer, claims]) => {
        const bearerToken = await signOidcTestJwt(issuer, {
          ...claims,
          aud: audience,
          exp: now + 600,
          iat: now - 5,
        });
        const { token } = await mintInstallToken({
          bearerToken,
          nowSeconds: now,
          fetchJwks: mockOidcFetch(issuer),
        });
        await expect(scopesForToken(token.id)).resolves.toHaveLength(1);
        return linkedWorkloads(token.id);
      }),
    );
    expect(linked).toEqual([[githubWorkload], [gitlabWorkload], [circleciWorkload]]);
  });

  it('honors install nonces that earlier releases stored for tokens without a jti', async () => {
    const issuer = await createOidcTestIssuer('https://oidc.vercel.com/acme');
    const project = vercelProject();
    const workloadId = await seedVercelWorkload(project);
    await seedOidcWorkloadGrant(testEnv, {
      workloadId,
      packageName: await seedPackageRow(),
      permission: 'read',
    });
    const { bearerToken, subject } = await vercelToken(issuer, project);
    // The row an earlier release wrote when it exchanged this token.
    await runRegistry(
      testEnv,
      Effect.gen(function* () {
        const hashing = yield* Hashing;
        const digest = yield* hashing.digestHex(
          'SHA-256',
          ['claims', issuer.issuer, subject, now - 10, now + 3600].join('\0'),
        );
        yield* consumeOidcReplayNonce({
          provider: 'vercel',
          issuer: issuer.issuer,
          subject,
          jwtId: `derived:${digest}\0install`,
          expiresAt: now + 3600,
          nowSeconds: now,
        });
      }),
    );

    const input = { nowSeconds: now, fetchJwks: mockOidcFetch(issuer) };
    await expect(installOutcome({ ...input, bearerToken })).resolves.toMatchObject({
      ok: false,
      status: 401,
    });
    await expect(installAudit(subject, 'failure')).resolves.toMatchObject({
      payload: { reason: 'replay_detected' },
    });
    const fresh = await vercelToken(issuer, project, { sub: subject, iat: now - 9 });
    await expect(
      installOutcome({ ...input, bearerToken: fresh.bearerToken }),
    ).resolves.toMatchObject({ ok: true });
  });

  it('unions the grants of every matching workload and uses the shortest lifetime', async () => {
    const issuer = await createOidcTestIssuer('https://oidc.vercel.com/acme');
    const project = vercelProject();
    const production = await seedVercelWorkload(
      project,
      { environments: ['production'] },
      { readTokenTtlSeconds: 600, name: 'Vercel production' },
    );
    const all = await seedVercelWorkload(
      project,
      { environments: ['preview', 'production'] },
      { readTokenTtlSeconds: 1800, name: 'Vercel all' },
    );
    const shared = await seedPackageRow();
    const productionOnly = await seedPackageRow();
    const allOnly = await seedPackageRow();
    await seedOidcWorkloadGrant(testEnv, {
      workloadId: production,
      packageName: shared,
      permission: 'read',
    });
    await seedOidcWorkloadGrant(testEnv, {
      workloadId: production,
      packageName: productionOnly,
      permission: 'read',
    });
    await seedOidcWorkloadGrant(testEnv, { workloadId: all, packageName: shared });
    await seedOidcWorkloadGrant(testEnv, {
      workloadId: all,
      packageName: allOnly,
      permission: 'read',
    });

    const { token } = await mintInstallToken({
      ...(await vercelToken(issuer, project)),
      nowSeconds: now,
      fetchJwks: mockOidcFetch(issuer),
    });
    expect(token.expiresAt).toBe(now + 600);
    expect(token.name).toMatch(/^OIDC install session for Vercel (production|all) and 1 more$/);
    expect((await scopesForToken(token.id)).map((scope) => scope.target).toSorted()).toEqual(
      [shared, productionOnly, allOnly].toSorted(),
    );
    expect((await scopesForToken(token.id)).every((scope) => scope.action === 'read')).toBe(true);
    await expect(linkedWorkloads(token.id)).resolves.toEqual([production, all].toSorted());
  });

  it('caps the token lifetime at the OIDC token expiry and refuses tokens about to expire', async () => {
    const issuer = await createOidcTestIssuer('https://oidc.vercel.com/acme');
    const project = vercelProject();
    const workloadId = await seedVercelWorkload(project);
    await seedOidcWorkloadGrant(testEnv, {
      workloadId,
      packageName: await seedPackageRow(),
      permission: 'read',
    });
    const fetchJwks = mockOidcFetch(issuer);
    const capped = await mintInstallToken({
      ...(await vercelToken(issuer, project, { exp: now + 400 })),
      nowSeconds: now,
      fetchJwks,
    });
    const expiring = await vercelToken(issuer, project, { exp: now + 30 });
    const refused = await installOutcome({ ...expiring, nowSeconds: now, fetchJwks });

    expect(capped.token.expiresAt).toBe(now + 400);
    expect(refused).toMatchObject({ ok: false, status: 401 });
    await expect(installAudit(expiring.subject, 'failure')).resolves.toMatchObject({
      payload: { reason: 'token_expiring', workloadIds: [workloadId] },
    });
  });

  it('skips archived organizations and refuses workloads without usable grants', async () => {
    const issuer = await createOidcTestIssuer('https://oidc.vercel.com/acme');
    const project = vercelProject();
    const workloadId = await seedVercelWorkload(project);
    const archived = await seedOrganizationRow('archived');
    await seedOidcWorkloadGrant(testEnv, {
      workloadId,
      organizationId: archived.id,
      permission: 'read',
    });
    const fetchJwks = mockOidcFetch(issuer);

    const first = await vercelToken(issuer, project);
    await expect(installOutcome({ ...first, nowSeconds: now, fetchJwks })).resolves.toMatchObject({
      ok: false,
    });
    await expect(installAudit(first.subject, 'failure')).resolves.toMatchObject({
      targetId: workloadId,
      payload: { reason: 'no_grants', packageCount: 0, scopeCount: 0 },
    });

    const packageName = await seedPackageRow();
    await seedOidcWorkloadGrant(testEnv, { workloadId, packageName, permission: 'read' });
    const second = await mintInstallToken({
      ...(await vercelToken(issuer, project)),
      nowSeconds: now,
      fetchJwks,
    });
    await expect(scopesForToken(second.token.id)).resolves.toEqual([
      { entity: 'package', action: 'read', target: packageName },
    ]);
  });

  it('ignores disabled workloads', async () => {
    const issuer = await createOidcTestIssuer('https://oidc.vercel.com/acme');
    const project = vercelProject();
    const workloadId = await seedVercelWorkload(project, undefined, { enabled: false });
    await seedOidcWorkloadGrant(testEnv, {
      workloadId,
      packageName: await seedPackageRow(),
      permission: 'read',
    });
    const token = await vercelToken(issuer, project);
    await expect(
      installOutcome({ ...token, nowSeconds: now, fetchJwks: mockOidcFetch(issuer) }),
    ).resolves.toMatchObject({ ok: false, status: 401 });
    await expect(installAudit(token.subject, 'failure')).resolves.toMatchObject({
      targetId: null,
      payload: { reason: 'no_matching_workload', workloadIds: [] },
    });
  });

  it('answers the generic 401 and writes nothing when the grant is removed before the session is persisted', async () => {
    const issuer = await createOidcTestIssuer('https://oidc.vercel.com/acme');
    const project = vercelProject();
    const name = `race-${randomAlphanumeric(12)}`;
    const workloadId = await seedVercelWorkload(project, undefined, { name });
    const packageName = await seedPackageRow();
    const grantId = await seedOidcWorkloadGrant(testEnv, {
      workloadId,
      packageName,
      permission: 'read',
    });
    const token = await vercelToken(issuer, project);
    const result = await runRegistry(
      testEnv,
      exchangeOidcTokenForInstallToken({
        ...token,
        nowSeconds: now,
        fetchJwks: mockOidcFetch(issuer),
      }).pipe(
        Effect.map((response) => ({ ok: true as const, response })),
        Effect.catchTag('OidcExchangeError', (error) =>
          Effect.succeed({ ok: false as const, status: error.status, message: error.message }),
        ),
        // A package owner removes the grant after the exchange matched the
        // workload and loaded its grants, right before the session batch runs.
        Effect.provide(
          databaseRunningBeforePersist(testEnv.DB, () =>
            testEnv.DB.prepare('DELETE FROM npm_workload_grants WHERE id = ?').bind(grantId).run(),
          ),
        ),
      ),
    );
    expect(result).toEqual({
      ok: false,
      status: 401,
      message: 'OIDC token exchange error - unauthorized',
    });
    await expect(
      testEnv.DB.prepare('SELECT count(*) AS count FROM npm_tokens WHERE name = ?')
        .bind(`OIDC install session for ${name}`)
        .first<{ count: number }>(),
    ).resolves.toEqual({ count: 0 });
    await expect(
      testEnv.DB.prepare('SELECT count(*) AS count FROM npm_token_scopes WHERE target = ?')
        .bind(packageName)
        .first<{ count: number }>(),
    ).resolves.toEqual({ count: 0 });
    await expect(
      testEnv.DB.prepare(
        'SELECT count(*) AS count FROM npm_oidc_session_workloads WHERE workload_id = ?',
      )
        .bind(workloadId)
        .first<{ count: number }>(),
    ).resolves.toEqual({ count: 0 });
    await expect(installAudit(token.subject, 'success')).resolves.toBeNull();
    await expect(installAudit(token.subject, 'failure')).resolves.toMatchObject({
      targetId: workloadId,
      payload: { reason: 'authorization_changed', workloadIds: [workloadId] },
    });
  });

  it('rejects a replayed token but lets the same CI token also publish once', async () => {
    const issuer = await createOidcTestIssuer('https://token.actions.githubusercontent.com');
    const owner = `owner-${crypto.randomUUID()}`;
    const repository = `repo-${crypto.randomUUID()}`;
    const workloadId = await seedOidcWorkload(testEnv, {
      provider: 'github',
      claims: { repository: 'acme/replay' },
      subjectOwnerId: owner,
      subjectId: repository,
      audience,
    });
    const packageName = await seedPackageRow();
    await seedOidcWorkloadGrant(testEnv, { workloadId, packageName });
    const subject = `repo:acme/replay:ref:refs/heads/main:${crypto.randomUUID()}`;
    const bearerToken = await signOidcTestJwt(issuer, {
      iss: issuer.issuer,
      sub: subject,
      aud: audience,
      exp: now + 600,
      iat: now - 5,
      jti: crypto.randomUUID(),
      repository: 'acme/replay',
      repository_owner_id: owner,
      repository_id: repository,
    });
    const input = { bearerToken, nowSeconds: now, fetchJwks: mockOidcFetch(issuer) };
    const first = await installOutcome(input);
    const replayed = await Promise.all([installOutcome(input), installOutcome(input)]);
    const published = await runRegistry(
      testEnv,
      exchangeOidcTokenForPackageToken({ ...input, packageName }).pipe(Effect.as('ok')),
    );

    expect(first).toMatchObject({ ok: true });
    expect(replayed).toMatchObject([
      { ok: false, status: 401 },
      { ok: false, status: 401 },
    ]);
    await expect(installAudit(subject, 'failure')).resolves.toMatchObject({
      payload: { reason: 'replay_detected' },
    });
    const rejections = await testEnv.DB.prepare(
      "SELECT count(*) AS count FROM audit_logs WHERE event_type = 'npm.oidc.install_exchange.failure' AND actor_label = ?",
    )
      .bind(await runRegistry(testEnv, hashOidcSubject(subject)))
      .first<{ count: number }>();
    expect(rejections?.count).toBe(1);
    expect(published).toBe('ok');
  });

  it('chunks scope and link inserts below the D1 bound parameter limit', async () => {
    const issuer = await createOidcTestIssuer('https://oidc.vercel.com/acme');
    const project = vercelProject();
    const workloadId = await seedVercelWorkload(project);
    await Promise.all(
      Array.from({ length: 45 }, async () => {
        const packageName = await seedPackageRow();
        await seedOidcWorkloadGrant(testEnv, { workloadId, packageName, permission: 'read' });
      }),
    );

    const counts: Array<number> = [];
    const outcome = await installOutcome(
      {
        ...(await vercelToken(issuer, project)),
        nowSeconds: now,
        fetchJwks: mockOidcFetch(issuer),
      },
      { ...testEnv, DB: parameterCountingDb(testEnv.DB, counts) },
    );
    if (!outcome.ok) {
      throw new Error(outcome.message);
    }

    const token = await tokenForSecret(outcome.response.token);
    await expect(scopesForToken(token!.id)).resolves.toHaveLength(45);
    expect(counts).toContain(100);
    expect(Math.max(...counts)).toBeLessThanOrEqual(100);
  });

  it(`refuses workloads granting more than ${MAX_INSTALL_SCOPE_ROWS} targets`, async () => {
    const issuer = await createOidcTestIssuer('https://oidc.vercel.com/acme');
    const project = vercelProject();
    const workloadId = await seedVercelWorkload(project);
    const prefix = `pkg-many-${crypto.randomUUID()}`;
    await testEnv.DB.prepare(
      `
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
        INSERT INTO npm_packages (name, normalized_name, visibility) SELECT ? || '-' || i, ? || '-' || i, 'private' FROM n
      `,
    )
      .bind(MAX_INSTALL_SCOPE_ROWS + 1, prefix, prefix)
      .run();
    await testEnv.DB.prepare(
      `
        INSERT INTO npm_workload_grants (id, workload_id, package_name, permission)
        SELECT 'wg_' || substr(hex(randomblob(16)), 1, 21), ?, name, 'read' FROM npm_packages WHERE name LIKE ? || '-%'
      `,
    )
      .bind(workloadId, prefix)
      .run();
    const token = await vercelToken(issuer, project);
    await expect(
      installOutcome({ ...token, nowSeconds: now, fetchJwks: mockOidcFetch(issuer) }),
    ).resolves.toMatchObject({ ok: false, status: 401 });
    await expect(installAudit(token.subject, 'failure')).resolves.toMatchObject({
      payload: { reason: 'too_many_grants', packageCount: MAX_INSTALL_SCOPE_ROWS + 1 },
    });
  });

  it('revokes live install tokens of a workload', async () => {
    const issuer = await createOidcTestIssuer('https://oidc.vercel.com/acme');
    const project = vercelProject();
    const workloadId = await seedVercelWorkload(project);
    await seedOidcWorkloadGrant(testEnv, {
      workloadId,
      packageName: await seedPackageRow(),
      permission: 'read',
    });
    const { token } = await mintInstallToken({
      ...(await vercelToken(issuer, project)),
      nowSeconds: now,
      fetchJwks: mockOidcFetch(issuer),
    });

    const revoked = await runRegistry(testEnv, revokeWorkloadSessions([workloadId], now + 10));
    const again = await runRegistry(testEnv, revokeWorkloadSessions([workloadId], now + 20));

    expect(revoked).toBe(1);
    expect(again).toBe(0);
    await expect(
      testEnv.DB.prepare('SELECT revoked_at AS revokedAt FROM npm_tokens WHERE id = ?')
        .bind(token.id)
        .first(),
    ).resolves.toEqual({ revokedAt: now + 10 });
  });
});

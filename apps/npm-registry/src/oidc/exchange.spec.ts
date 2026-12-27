import { Hashing } from '@tarlane/crypto';
import { Database, makeDatabase } from '@tarlane/db/d1';
import { testClient } from '@tarlane/db/test/client';
import { applyD1Migrations } from 'cloudflare:test';
import { Effect, Layer, Schema } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';

import type { Env } from '../env.ts';
import type { JsonRecord } from '../runtime/json.ts';

import { isJsonRecord } from '../runtime/json.ts';
import { testEnv } from '../test/env.ts';
import { oidcKeysRuntime, seedOidcWorkload, seedOidcWorkloadGrant } from '../test/oidc.ts';
import { runRegistry } from '../test/run.ts';
import { exchangeOidcTokenForPackageToken } from './exchange.ts';
import { verifyOidcJwt } from './jwt.ts';
import { consumeOidcReplayNonce } from './replay.ts';
import { hashOidcSubject } from './subjects.ts';

type ClaimMap = { readonly [key: string]: Schema.Json | undefined };
type WorkloadClaimsInput = Parameters<typeof seedOidcWorkload>[1]['claims'];
type ExpectedFailureAudit = {
  readonly provider?: string;
  readonly issuer?: string;
  readonly workloadIds?: ReadonlyArray<string>;
  readonly grantIds?: ReadonlyArray<string>;
  readonly reason?: string;
  readonly hasJti?: boolean;
  readonly subjectHash?: string;
  readonly actions?: ReadonlyArray<string>;
};

const decodeJsonRecord = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const decodeUnionAuditPayload = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      actions: Schema.Array(Schema.String),
      workloadIds: Schema.Array(Schema.String),
      grantIds: Schema.Array(Schema.String),
    }),
  ),
);

/**
 * Runs an exchange and reports the outcome as data for concise assertions.
 */
function exchangeOutcome(
  environment: Env,
  input: Parameters<typeof exchangeOidcTokenForPackageToken>[0],
) {
  return runRegistry(
    environment,
    exchangeOidcTokenForPackageToken(input).pipe(
      Effect.map((response) => ({ ok: true as const, response })),
      Effect.catchTag('OidcExchangeError', (error) =>
        Effect.succeed({ ok: false as const, status: error.status, message: error.message }),
      ),
    ),
  );
}

/**
 * Runs JWT verification and reports the outcome as data for concise assertions.
 */
function verifyOutcome(...args: Parameters<typeof verifyOidcJwt>) {
  return oidcKeysRuntime.runPromise(
    verifyOidcJwt(...args).pipe(
      Effect.map((jwt) => ({ ok: true as const, jwt })),
      Effect.catchTag('OidcJwtError', (error) =>
        Effect.succeed({ ok: false as const, reason: error.reason }),
      ),
    ),
  );
}

type JwksFixture = {
  issuer: string;
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JsonRecord;
};

const audience = 'npm:registry.npmjs.org';
const exchangeEnv: Env = { ...testEnv, OIDC_AUDIENCE: audience };

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe('OIDC token exchange', () => {
  it('mints a short-lived OIDC npm token for a GitHub workload with a package publish grant', async () => {
    const now = 1_900_000_000;
    const packageName = `pkg-oidc-success-${crypto.randomUUID()}`;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    const trustedPublisherId = crypto.randomUUID();
    await seedPackage(packageName);
    const { workloadId } = await seedTrustedPublisher({
      id: trustedPublisherId,
      packageName,
      provider: 'github',
      claims: {
        repository: 'tarlane-dev/registry',
        workflow_ref: { file: 'publish.yml' },
        environment: 'production',
      },
    });
    const bearerToken = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/registry:environment:production',
      aud: audience,
      exp: now + 300,
      iat: now - 30,
      jti: 'jwt-id-success',
      repository: 'tarlane-dev/registry',
      repository_id: '123',
      repository_owner_id: '456',
      ref: 'refs/heads/main',
      sha: 'abc123',
      run_id: '1001',
      run_attempt: '2',
      workflow_ref: 'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/main',
      environment: 'production',
    });
    const exchanged = await exchangeOutcome(exchangeEnv, {
      packageName,
      bearerToken,
      nowSeconds: now,
      fetchJwks: createMockOidcFetch(fixture),
    });
    expect(exchanged).toMatchObject({
      ok: true,
      response: {
        token_type: 'oidc',
        token: expect.stringMatching(/^npm_[A-Za-z0-9_-]+$/),
        created: '2030-03-17T17:46:40.000Z',
        expires: '2030-03-17T18:46:40.000Z',
      },
    });
    if (!exchanged.ok) {
      throw new Error(exchanged.message);
    }

    const tokenRow = await tokenForSecret(exchanged.response.token);
    expect(tokenRow).toMatchObject({
      kind: 'oidc_session',
      readonly: 0,
      expiresAt: now + 3600,
    });
    expect(tokenRow?.id).toMatch(/^tok_[A-Za-z0-9]{21}$/);
    const scopes = await scopesForToken(tokenRow!.id);
    expect(scopes).toEqual([
      { entity: 'package', action: 'publish', target: packageName },
      { entity: 'package', action: 'read', target: packageName },
      { entity: 'package', action: 'stage', target: packageName },
    ]);
    const session = await testEnv.DB.prepare(
      `
        SELECT
          token_id AS tokenId,
          kind,
          provider,
          client_metadata_json AS clientMetadataJson,
          provider_subject_hash AS providerSubjectHash,
          repository,
          ref,
          sha,
          run_id AS runId,
          run_attempt AS runAttempt,
          workflow_ref AS workflowRef,
          environment,
          expires_at AS expiresAt,
          created_at AS createdAt
        FROM npm_oidc_sessions
        WHERE token_id = ?
      `,
    )
      .bind(tokenRow!.id)
      .first();
    expect(session).toMatchObject({
      kind: 'publish',
      provider: 'github',
      clientMetadataJson: '{}',
      providerSubjectHash: await runRegistry(
        testEnv,
        hashOidcSubject('repo:tarlane-dev/registry:environment:production'),
      ),
      repository: 'tarlane-dev/registry',
      ref: 'refs/heads/main',
      sha: 'abc123',
      runId: '1001',
      runAttempt: '2',
      workflowRef: 'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/main',
      environment: 'production',
      expiresAt: now + 3600,
      createdAt: now,
    });
    await expect(linkedWorkloads(tokenRow!.id)).resolves.toEqual([workloadId]);
    await expect(lastExchangedAt(workloadId)).resolves.toBe(now);

    const event = await registryEventForPackage(packageName, 'npm.oidc.exchange.success');
    expect(event).toMatchObject({
      eventType: 'npm.oidc.exchange.success',
      packageName,
      version: null,
      tokenId: null,
      ipAddress: null,
      userAgent: null,
    });
    expect(event?.actor).not.toBe('repo:tarlane-dev/registry:environment:production');
    const payload = decodeJsonRecord(event?.payloadJson ?? '{}');
    expect(payload).toMatchObject({
      provider: 'github',
      issuer: 'https://token.actions.githubusercontent.com',
      workloadIds: [workloadId],
      grantIds: [trustedPublisherId],
      actions: ['publish', 'stage'],
      hasJti: true,
    });
    expect(payload).not.toHaveProperty('trustedPublisherId');
    expect(typeof payload.subjectHash).toBe('string');
    expect(JSON.stringify(payload)).not.toContain(bearerToken);
    expect(JSON.stringify(payload)).not.toContain(
      'repo:tarlane-dev/registry:environment:production',
    );
    expect(payload).not.toHaveProperty('subject');
    expect(payload).not.toHaveProperty('jti');
  });

  it('rejects replayed GitHub OIDC tokens before minting another npm token', async () => {
    const now = 1_900_000_000;
    const packageName = `pkg-oidc-replay-${crypto.randomUUID()}`;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    await seedPackage(packageName);
    await seedTrustedPublisher({
      id: crypto.randomUUID(),
      packageName,
      provider: 'github',
      claims: {
        repository: 'tarlane-dev/registry',
        workflow_ref: { file: 'publish.yml' },
      },
    });
    const bearerToken = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/registry:ref:refs/heads/main',
      aud: audience,
      exp: now + 300,
      iat: now - 30,
      jti: 'jwt-id-replay',
      repository: 'tarlane-dev/registry',
      repository_id: '123',
      repository_owner_id: '456',
      workflow_ref: 'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/main',
    });
    const input = {
      packageName,
      bearerToken,
      nowSeconds: now,
      fetchJwks: createMockOidcFetch(fixture),
    };
    const firstExchange = await exchangeOutcome(exchangeEnv, input);
    expect(firstExchange).toMatchObject({
      ok: true,
      response: { token_type: 'oidc', token: expect.stringMatching(/^npm_/) },
    });

    await expect(exchangeOutcome(exchangeEnv, input)).resolves.toEqual({
      ok: false,
      status: 401,
      message: 'OIDC token exchange error - unauthorized',
    });
    await expect(countOidcTokensForPackage(packageName)).resolves.toBe(1);
    await expectOidcFailureAudit(packageName, {
      provider: 'github',
      issuer: 'https://token.actions.githubusercontent.com',
      workloadIds: [expect.any(String)],
      reason: 'replay_detected',
      hasJti: true,
    });
  });

  it('rejects replayed CircleCI OIDC tokens that carry no jti', async () => {
    const now = 1_900_000_000;
    const packageName = `pkg-oidc-circleci-replay-${crypto.randomUUID()}`;
    const orgId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const pipelineDefinitionId = crypto.randomUUID();
    const fixture = await createEs256Fixture(`https://oidc.circleci.com/org/${orgId}`);
    await seedPackage(packageName);
    await seedTrustedPublisher({
      id: crypto.randomUUID(),
      packageName,
      provider: 'circleci',
      repositoryId: projectId,
      repositoryOwnerId: orgId,
      claims: {
        'oidc.circleci.com/org-id': orgId,
        'oidc.circleci.com/project-id': projectId,
        'oidc.circleci.com/pipeline-definition-id': pipelineDefinitionId,
        'oidc.circleci.com/vcs-origin': 'github.com/tarlane-dev/registry',
      },
    });
    const claims = {
      iss: fixture.issuer,
      sub: `org/${orgId}/project/${projectId}/user/test`,
      aud: audience,
      exp: now + 300,
      iat: now - 30,
      'oidc.circleci.com/org-id': orgId,
      'oidc.circleci.com/project-id': projectId,
      'oidc.circleci.com/pipeline-definition-id': pipelineDefinitionId,
      'oidc.circleci.com/vcs-origin': 'github.com/tarlane-dev/registry',
    };
    const bearerToken = await signJwt(fixture, claims);
    const input = {
      packageName,
      bearerToken,
      nowSeconds: now,
      fetchJwks: createMockOidcFetch(fixture),
    };
    await expect(exchangeOutcome(exchangeEnv, input)).resolves.toMatchObject({ ok: true });
    await expect(exchangeOutcome(exchangeEnv, input)).resolves.toEqual({
      ok: false,
      status: 401,
      message: 'OIDC token exchange error - unauthorized',
    });
    // Replay inside the (exp, exp + skew] window is still rejected.
    await expect(
      exchangeOutcome(exchangeEnv, { ...input, nowSeconds: now + 330 }),
    ).resolves.toMatchObject({
      ok: false,
      status: 401,
    });
    await expect(countOidcTokensForPackage(packageName)).resolves.toBe(1);

    // Another job whose token shares the subject and both timestamps is a new exchange, once.
    const otherJob = {
      ...input,
      bearerToken: await signJwt(fixture, {
        ...claims,
        'oidc.circleci.com/job-id': crypto.randomUUID(),
      }),
    };
    await expect(exchangeOutcome(exchangeEnv, otherJob)).resolves.toMatchObject({ ok: true });
    await expect(exchangeOutcome(exchangeEnv, otherJob)).resolves.toMatchObject({
      ok: false,
      status: 401,
    });

    // A fresh token (different iat) is a new exchange.
    const freshToken = await signJwt(fixture, { ...claims, iat: now - 20 });
    await expect(
      exchangeOutcome(exchangeEnv, { ...input, bearerToken: freshToken }),
    ).resolves.toMatchObject({
      ok: true,
    });
  });

  it('honors nonces that earlier releases stored for CircleCI tokens without a jti', async () => {
    const now = 1_900_000_000;
    const orgId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const pipelineDefinitionId = crypto.randomUUID();
    const fixture = await createEs256Fixture(`https://oidc.circleci.com/org/${orgId}`);
    const workloadClaims = {
      'oidc.circleci.com/org-id': orgId,
      'oidc.circleci.com/project-id': projectId,
      'oidc.circleci.com/pipeline-definition-id': pipelineDefinitionId,
      'oidc.circleci.com/vcs-origin': 'github.com/tarlane-dev/registry',
    };
    const exchangedBefore = `pkg-oidc-cc-prior-${crypto.randomUUID()}`;
    const untouched = `pkg-oidc-cc-new-${crypto.randomUUID()}`;
    await [exchangedBefore, untouched].reduce(async (previous, packageName) => {
      await previous;
      await seedPackage(packageName);
      await seedTrustedPublisher({
        id: crypto.randomUUID(),
        packageName,
        provider: 'circleci',
        repositoryId: projectId,
        repositoryOwnerId: orgId,
        claims: workloadClaims,
      });
    }, Promise.resolve());

    const subject = `org/${orgId}/project/${projectId}/user/test`;
    const issuedAt = now - 30;
    const expiresAt = now + 300;
    const jobToken = (iat: number) =>
      signJwt(fixture, {
        iss: fixture.issuer,
        sub: subject,
        aud: audience,
        exp: expiresAt,
        iat,
        'oidc.circleci.com/job-id': crypto.randomUUID(),
        ...workloadClaims,
      });
    // The row an earlier release wrote when it exchanged a token with these claims.
    await runRegistry(
      exchangeEnv,
      Effect.gen(function* () {
        const hashing = yield* Hashing;
        const digest = yield* hashing.digestHex(
          'SHA-256',
          ['claims', fixture.issuer, subject, issuedAt, expiresAt].join('\0'),
        );
        yield* consumeOidcReplayNonce({
          provider: 'circleci',
          issuer: fixture.issuer,
          subject,
          jwtId: `derived:${digest}\0package:${exchangedBefore}`,
          expiresAt,
          nowSeconds: now,
        });
      }),
    );

    const input = { nowSeconds: now, fetchJwks: createMockOidcFetch(fixture) };
    const bearerToken = await jobToken(issuedAt);
    await expect(
      exchangeOutcome(exchangeEnv, { ...input, bearerToken, packageName: exchangedBefore }),
    ).resolves.toEqual({
      ok: false,
      status: 401,
      message: 'OIDC token exchange error - unauthorized',
    });
    await expect(countOidcTokensForPackage(exchangedBefore)).resolves.toBe(0);
    await expectOidcFailureAudit(exchangedBefore, {
      provider: 'circleci',
      reason: 'replay_detected',
      hasJti: false,
    });

    // The stored nonce covers one package and one set of claims, nothing else.
    await expect(
      exchangeOutcome(exchangeEnv, { ...input, bearerToken, packageName: untouched }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      exchangeOutcome(exchangeEnv, {
        ...input,
        bearerToken: await jobToken(issuedAt),
        packageName: untouched,
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      exchangeOutcome(exchangeEnv, {
        ...input,
        bearerToken: await jobToken(issuedAt + 1),
        packageName: exchangedBefore,
      }),
    ).resolves.toMatchObject({ ok: true });
  });

  it('exchanges one CI token once per package but never twice for the same package', async () => {
    const now = 1_900_000_000;
    const first = `pkg-oidc-multi-a-${crypto.randomUUID()}`;
    const second = `pkg-oidc-multi-b-${crypto.randomUUID()}`;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    await [first, second].reduce(async (previous, packageName) => {
      await previous;
      await seedPackage(packageName);
      await seedTrustedPublisher({
        id: crypto.randomUUID(),
        packageName,
        provider: 'github',
        claims: { repository: 'tarlane-dev/registry', workflow_ref: { file: 'publish.yml' } },
      });
    }, Promise.resolve());

    const bearerToken = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/registry:ref:refs/heads/main',
      aud: audience,
      exp: now + 300,
      iat: now - 30,
      jti: `jwt-id-multi-${crypto.randomUUID()}`,
      repository: 'tarlane-dev/registry',
      repository_id: '123',
      repository_owner_id: '456',
      workflow_ref: 'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/main',
    });
    const input = { bearerToken, nowSeconds: now, fetchJwks: createMockOidcFetch(fixture) };
    await expect(
      exchangeOutcome(exchangeEnv, { ...input, packageName: first }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      exchangeOutcome(exchangeEnv, { ...input, packageName: second }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      exchangeOutcome(exchangeEnv, { ...input, packageName: first }),
    ).resolves.toMatchObject({
      ok: false,
      status: 401,
    });
    await expect(
      exchangeOutcome(exchangeEnv, { ...input, packageName: second }),
    ).resolves.toMatchObject({
      ok: false,
      status: 401,
    });
  });

  it('exchanges one jti-less CircleCI token for two packages', async () => {
    const now = 1_900_000_000;
    const orgId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const pipelineDefinitionId = crypto.randomUUID();
    const fixture = await createEs256Fixture(`https://oidc.circleci.com/org/${orgId}`);
    const names = [`pkg-oidc-cc-a-${crypto.randomUUID()}`, `pkg-oidc-cc-b-${crypto.randomUUID()}`];
    await names.reduce(async (previous, packageName) => {
      await previous;
      await seedPackage(packageName);
      await seedTrustedPublisher({
        id: crypto.randomUUID(),
        packageName,
        provider: 'circleci',
        repositoryId: projectId,
        repositoryOwnerId: orgId,
        claims: {
          'oidc.circleci.com/org-id': orgId,
          'oidc.circleci.com/project-id': projectId,
          'oidc.circleci.com/pipeline-definition-id': pipelineDefinitionId,
          'oidc.circleci.com/vcs-origin': 'github.com/tarlane-dev/registry',
        },
      });
    }, Promise.resolve());

    const bearerToken = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: `org/${orgId}/project/${projectId}/user/test`,
      aud: audience,
      exp: now + 300,
      iat: now - 30,
      'oidc.circleci.com/org-id': orgId,
      'oidc.circleci.com/project-id': projectId,
      'oidc.circleci.com/pipeline-definition-id': pipelineDefinitionId,
      'oidc.circleci.com/vcs-origin': 'github.com/tarlane-dev/registry',
    });
    const input = { bearerToken, nowSeconds: now, fetchJwks: createMockOidcFetch(fixture) };

    await Promise.all(
      names.map(async (packageName) => {
        await expect(
          exchangeOutcome(exchangeEnv, { ...input, packageName }),
        ).resolves.toMatchObject({
          ok: true,
        });
      }),
    );

    await expect(
      exchangeOutcome(exchangeEnv, { ...input, packageName: names[0] ?? '' }),
    ).resolves.toMatchObject({
      ok: false,
      status: 401,
    });
  });

  it('rejects replaying a GitHub OIDC token inside the (exp, exp + skew] window', async () => {
    const now = 1_900_000_000;
    const packageName = `pkg-oidc-window-${crypto.randomUUID()}`;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    await seedPackage(packageName);
    await seedTrustedPublisher({
      id: crypto.randomUUID(),
      packageName,
      provider: 'github',
      claims: { repository: 'tarlane-dev/registry', workflow_ref: { file: 'publish.yml' } },
    });
    const bearerToken = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/registry:ref:refs/heads/main',
      aud: audience,
      exp: now + 300,
      iat: now - 30,
      jti: 'jwt-id-window',
      repository: 'tarlane-dev/registry',
      repository_id: '123',
      repository_owner_id: '456',
      workflow_ref: 'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/main',
    });
    const input = {
      packageName,
      bearerToken,
      nowSeconds: now,
      fetchJwks: createMockOidcFetch(fixture),
    };
    await expect(exchangeOutcome(exchangeEnv, input)).resolves.toMatchObject({ ok: true });
    // Past exp but within the verifier's 60 s clock skew.
    await expect(
      exchangeOutcome(exchangeEnv, { ...input, nowSeconds: now + 330 }),
    ).resolves.toMatchObject({
      ok: false,
      status: 401,
    });
    await expect(countOidcTokensForPackage(packageName)).resolves.toBe(1);
  });

  it('does not consume replay before a workload publish grant is proven', async () => {
    const now = 1_900_000_000;
    const unmatchedPackageName = `pkg-oidc-replay-unmatched-${crypto.randomUUID()}`;
    const matchedPackageName = `pkg-oidc-replay-matched-${crypto.randomUUID()}`;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    const bearerToken = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/registry:ref:refs/heads/main',
      aud: audience,
      exp: now + 300,
      iat: now - 30,
      jti: `jwt-id-unmatched-first-${crypto.randomUUID()}`,
      repository: 'tarlane-dev/registry',
      repository_id: '123',
      repository_owner_id: '456',
      workflow_ref: 'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/main',
    });
    await seedPackage(unmatchedPackageName);
    await seedPackage(matchedPackageName);
    await seedTrustedPublisher({
      id: crypto.randomUUID(),
      packageName: unmatchedPackageName,
      provider: 'github',
      claims: {
        repository: 'tarlane-dev/other',
      },
    });
    await seedTrustedPublisher({
      id: crypto.randomUUID(),
      packageName: matchedPackageName,
      provider: 'github',
      claims: {
        repository: 'tarlane-dev/registry',
        workflow_ref: { file: 'publish.yml' },
      },
    });
    const input = {
      bearerToken,
      nowSeconds: now,
      fetchJwks: createMockOidcFetch(fixture),
    };
    await expect(
      exchangeOutcome(exchangeEnv, {
        ...input,
        packageName: unmatchedPackageName,
      }),
    ).resolves.toEqual({
      ok: false,
      status: 401,
      message: 'OIDC token exchange error - unauthorized',
    });
    await expect(
      exchangeOutcome(exchangeEnv, {
        ...input,
        packageName: matchedPackageName,
      }),
    ).resolves.toMatchObject({
      ok: true,
      response: { token_type: 'oidc', token: expect.stringMatching(/^npm_/) },
    });
    await expect(countOidcTokensForPackage(unmatchedPackageName)).resolves.toBe(0);
    await expect(countOidcTokensForPackage(matchedPackageName)).resolves.toBe(1);
  });

  it('rejects an OIDC token with the wrong audience without writing an audit row', async () => {
    const now = 1_900_000_000;
    const packageName = `pkg-oidc-audience-${crypto.randomUUID()}`;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    await seedPackage(packageName);
    await seedTrustedPublisher({
      id: crypto.randomUUID(),
      packageName,
      provider: 'github',
      claims: { repository: 'tarlane-dev/registry' },
    });
    const bearerToken = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/registry',
      aud: 'npm:other',
      exp: now + 300,
      repository: 'tarlane-dev/registry',
      repository_id: '123',
      repository_owner_id: '456',
    });
    await expect(
      exchangeOutcome(exchangeEnv, {
        packageName,
        bearerToken,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }),
    ).resolves.toEqual({
      ok: false,
      status: 401,
      message: 'OIDC token exchange error - unauthorized',
    });

    await expectNoOidcFailureAudit(packageName);
  });

  it('rejects an expired OIDC token without writing an audit row', async () => {
    const now = 1_900_000_000;
    const packageName = `pkg-oidc-expired-${crypto.randomUUID()}`;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    await seedPackage(packageName);
    await seedTrustedPublisher({
      id: crypto.randomUUID(),
      packageName,
      provider: 'github',
      claims: { repository: 'tarlane-dev/registry' },
    });
    const bearerToken = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/registry',
      aud: audience,
      exp: now - 60,
      jti: 'jwt-id-expired',
      repository: 'tarlane-dev/registry',
      repository_id: '123',
      repository_owner_id: '456',
    });
    await expect(
      exchangeOutcome(exchangeEnv, {
        packageName,
        bearerToken,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }),
    ).resolves.toEqual({
      ok: false,
      status: 401,
      message: 'OIDC token exchange error - unauthorized',
    });

    await expectNoOidcFailureAudit(packageName);
  });

  it('rejects GitHub OIDC tokens that omit the required JWT id without writing an audit row', async () => {
    const now = 1_900_000_000;
    const packageName = `pkg-oidc-missing-jti-${crypto.randomUUID()}`;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    await seedPackage(packageName);
    await seedTrustedPublisher({
      id: crypto.randomUUID(),
      packageName,
      provider: 'github',
      claims: { repository: 'tarlane-dev/registry' },
    });
    const bearerToken = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/registry',
      aud: audience,
      exp: now + 300,
      repository: 'tarlane-dev/registry',
      repository_id: '123',
      repository_owner_id: '456',
    });
    await expect(
      exchangeOutcome(exchangeEnv, {
        packageName,
        bearerToken,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }),
    ).resolves.toEqual({
      ok: false,
      status: 401,
      message: 'OIDC token exchange error - unauthorized',
    });

    await expectNoOidcFailureAudit(packageName);
  });

  it('answers unknown OIDC exchange packages with the same unauthorized error as bad tokens', async () => {
    await expect(
      exchangeOutcome(exchangeEnv, {
        packageName: `pkg-oidc-missing-${crypto.randomUUID()}`,
        bearerToken: 'not-a-jwt',
        nowSeconds: 1_900_000_000,
        fetchJwks: () => {
          throw new Error('malformed token must not fetch');
        },
      }),
    ).resolves.toEqual({
      ok: false,
      status: 401,
      message: 'OIDC token exchange error - unauthorized',
    });
  });

  it('samples unmatched signed tokens by stable repository identity and hour', async () => {
    const nowSeconds = 1_900_000_000;
    const packageName = `pkg-oidc-no-trust-${crypto.randomUUID()}`;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    const otherPackageName = `pkg-oidc-no-trust-${crypto.randomUUID()}`;
    await seedPackage(packageName);
    await seedPackage(otherPackageName);
    const claims = {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/registry:ref:refs/heads/main',
      aud: audience,
      exp: nowSeconds + 300,
      iat: nowSeconds - 30,
      jti: `jwt-id-no-trust-${crypto.randomUUID()}`,
      repository: 'tarlane-dev/registry',
      repository_id: `no-workload-${crypto.randomUUID()}`,
      repository_owner_id: '456',
      workflow_ref: 'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/main',
    };
    const bearerToken = await signJwt(fixture, claims);
    const fetchJwks = createMockOidcFetch(fixture);
    const result = await exchangeOutcome(exchangeEnv, {
      packageName,
      bearerToken,
      nowSeconds,
      fetchJwks,
    });
    expect(result).toEqual({
      ok: false,
      status: 401,
      message: 'OIDC token exchange error - unauthorized',
    });
    const freshToken = await signJwt(fixture, {
      ...claims,
      sub: 'repo:tarlane-dev/registry:ref:refs/heads/preview',
      jti: crypto.randomUUID(),
    });
    await expect(
      exchangeOutcome(exchangeEnv, {
        packageName: otherPackageName,
        bearerToken: freshToken,
        nowSeconds,
        fetchJwks,
      }),
    ).resolves.toEqual(result);
    await expectNoOidcFailureAudit(otherPackageName);

    const nextHour = nowSeconds + 60 * 60;
    const laterToken = await signJwt(fixture, {
      ...claims,
      iat: nextHour,
      exp: nextHour + 300,
      jti: crypto.randomUUID(),
    });
    await expect(
      exchangeOutcome(exchangeEnv, {
        packageName: otherPackageName,
        bearerToken: laterToken,
        nowSeconds: nextHour,
        fetchJwks,
      }),
    ).resolves.toEqual(result);
    await expectOidcFailureAudit(otherPackageName, { reason: 'no_matching_workload' });
    await expectOidcFailureAudit(packageName, {
      provider: 'github',
      issuer: 'https://token.actions.githubusercontent.com',
      workloadIds: [],
      reason: 'no_matching_workload',
      hasJti: true,
    });
  });

  it('rejects unmatched workload claims', async () => {
    const now = 1_900_000_000;
    const packageName = `pkg-oidc-unmatched-${crypto.randomUUID()}`;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    await seedPackage(packageName);
    await seedTrustedPublisher({
      id: crypto.randomUUID(),
      packageName,
      provider: 'github',
      claims: { repository: 'tarlane-dev/registry' },
    });
    const bearerToken = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/other',
      aud: audience,
      exp: now + 300,
      jti: 'jwt-id-unmatched',
      repository: 'tarlane-dev/other',
    });
    await expect(
      exchangeOutcome(exchangeEnv, {
        packageName,
        bearerToken,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }),
    ).resolves.toEqual({
      ok: false,
      status: 401,
      message: 'OIDC token exchange error - unauthorized',
    });

    await expectOidcFailureAudit(packageName, {
      provider: 'github',
      issuer: 'https://token.actions.githubusercontent.com',
      workloadIds: [],
      reason: 'no_matching_workload',
      hasJti: true,
    });
  });

  it('rejects OIDC tokens whose immutable repository id does not match the workload', async () => {
    const now = 1_900_000_000;
    const packageName = `pkg-oidc-repository-takeover-${crypto.randomUUID()}`;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    await seedPackage(packageName);
    await seedTrustedPublisher({
      id: crypto.randomUUID(),
      packageName,
      provider: 'github',
      claims: { repository: 'tarlane-dev/registry' },
      repositoryId: '123',
      repositoryOwnerId: '456',
    });
    const bearerToken = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/registry',
      aud: audience,
      exp: now + 300,
      jti: `jwt-id-takeover-${crypto.randomUUID()}`,
      repository: 'tarlane-dev/registry',
      repository_id: '999',
      repository_owner_id: '456',
    });
    await expect(
      exchangeOutcome(exchangeEnv, {
        packageName,
        bearerToken,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }),
    ).resolves.toEqual({
      ok: false,
      status: 401,
      message: 'OIDC token exchange error - unauthorized',
    });
    await expectOidcFailureAudit(packageName, {
      provider: 'github',
      issuer: 'https://token.actions.githubusercontent.com',
      workloadIds: [],
      reason: 'no_matching_workload',
      hasJti: true,
    });
  });

  it('uses a custom configured audience when the token and workload match it', async () => {
    const now = 1_900_000_000;
    const customAudience = `npm:custom-registry-${crypto.randomUUID()}`;
    const packageName = `pkg-oidc-custom-audience-${crypto.randomUUID()}`;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    await seedPackage(packageName);
    await seedTrustedPublisher({
      id: crypto.randomUUID(),
      packageName,
      provider: 'github',
      claims: { repository: 'tarlane-dev/registry' },
      audience: customAudience,
    });
    const bearerToken = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/registry',
      aud: customAudience,
      exp: now + 300,
      jti: 'jwt-id-custom-audience',
      repository: 'tarlane-dev/registry',
      repository_id: '123',
      repository_owner_id: '456',
    });
    const customEnv: Env = { ...testEnv, OIDC_AUDIENCE: customAudience };
    const exchanged = await exchangeOutcome(customEnv, {
      packageName,
      bearerToken,
      nowSeconds: now,
      fetchJwks: createMockOidcFetch(fixture),
    });
    expect(exchanged).toMatchObject({
      ok: true,
      response: { token_type: 'oidc', token: expect.stringMatching(/^npm_/) },
    });
  });

  it('requires the OIDC audience to be configured instead of falling back to npm public registry', async () => {
    const now = 1_900_000_000;
    const packageName = `pkg-oidc-missing-audience-${crypto.randomUUID()}`;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    await seedPackage(packageName);
    await seedTrustedPublisher({
      id: crypto.randomUUID(),
      packageName,
      provider: 'github',
      claims: { repository: 'tarlane-dev/registry' },
    });
    const bearerToken = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/registry',
      aud: audience,
      exp: now + 300,
      jti: 'jwt-id-missing-audience',
      repository: 'tarlane-dev/registry',
      repository_id: '123',
      repository_owner_id: '456',
    });
    const blankAudienceEnv: Env = { ...testEnv, OIDC_AUDIENCE: '   ' };
    const exchanged = await exchangeOutcome(blankAudienceEnv, {
      packageName,
      bearerToken,
      nowSeconds: now,
      fetchJwks: createMockOidcFetch(fixture),
    });
    expect(exchanged).toEqual({
      ok: false,
      status: 500,
      message: 'OIDC token exchange error - internal server error',
    });
  });

  it('cleans up an inserted token if a later token scope write fails', async () => {
    const now = 1_900_000_000;
    const packageName = `pkg-oidc-cleanup-${crypto.randomUUID()}`;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    await seedPackage(packageName);
    await seedTrustedPublisher({
      id: crypto.randomUUID(),
      packageName,
      provider: 'github',
      claims: { repository: 'tarlane-dev/registry' },
    });
    const bearerToken = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/registry',
      aud: audience,
      exp: now + 300,
      jti: 'jwt-id-cleanup',
      repository: 'tarlane-dev/registry',
      repository_id: '123',
      repository_owner_id: '456',
    });
    const exchanged = await exchangeOutcome(
      { ...exchangeEnv, DB: createDbThatFailsOnTokenScopeInsert(testEnv.DB) },
      {
        packageName,
        bearerToken,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      },
    );
    expect(exchanged).toEqual({
      ok: false,
      status: 500,
      message: 'OIDC token exchange error - internal server error',
    });
    await expect(countOidcTokensForPackage(packageName)).resolves.toBe(0);
    await expect(countTokenScopesForPackage(packageName)).resolves.toBe(0);
    const event = await registryEventForPackage(packageName, 'npm.oidc.exchange.failure');
    const payload = decodeJsonRecord(event?.payloadJson ?? '{}');
    expect(payload).toMatchObject({
      provider: 'github',
      issuer: 'https://token.actions.githubusercontent.com',
      workloadIds: [expect.any(String)],
      reason: 'internal_error',
      hasJti: true,
    });
    expect(JSON.stringify(payload)).not.toContain(bearerToken);
    expect(JSON.stringify(payload)).not.toContain('repo:tarlane-dev/registry');
  });

  it('audits an internal error if initial token persistence fails', async () => {
    const now = 1_900_000_000;
    const packageName = `pkg-oidc-token-insert-failure-${crypto.randomUUID()}`;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    await seedPackage(packageName);
    await seedTrustedPublisher({
      id: crypto.randomUUID(),
      packageName,
      provider: 'github',
      claims: { repository: 'tarlane-dev/registry' },
    });
    const bearerToken = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/registry',
      aud: audience,
      exp: now + 300,
      jti: 'jwt-id-token-insert-failure',
      repository: 'tarlane-dev/registry',
      repository_id: '123',
      repository_owner_id: '456',
    });
    const exchanged = await exchangeOutcome(
      { ...exchangeEnv, DB: createDbThatFailsOnTokenInsert(testEnv.DB) },
      {
        packageName,
        bearerToken,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      },
    );
    expect(exchanged).toEqual({
      ok: false,
      status: 500,
      message: 'OIDC token exchange error - internal server error',
    });
    await expect(countOidcTokensForPackage(packageName)).resolves.toBe(0);
    await expect(countTokenScopesForPackage(packageName)).resolves.toBe(0);
    const event = await registryEventForPackage(packageName, 'npm.oidc.exchange.failure');
    const payload = decodeJsonRecord(event?.payloadJson ?? '{}');
    expect(payload).toMatchObject({
      provider: 'github',
      issuer: 'https://token.actions.githubusercontent.com',
      workloadIds: [expect.any(String)],
      reason: 'internal_error',
      hasJti: true,
    });
    expect(JSON.stringify(payload)).not.toContain(bearerToken);
    expect(JSON.stringify(payload)).not.toContain('repo:tarlane-dev/registry');
  });
});

/**
 * A GitHub identity no other test uses.
 */
function uniqueIdentity(name: string) {
  return {
    repository: `acme/${name}-${crypto.randomUUID()}`,
    ownerId: `owner-${crypto.randomUUID()}`,
    repositoryId: `repo-${crypto.randomUUID()}`,
  };
}

/**
 * Seeds a GitHub workload for an identity.
 */
function seedGithubWorkload(
  identity: ReturnType<typeof uniqueIdentity>,
  claims: WorkloadClaimsInput = { repository: identity.repository },
  options: { enabled?: boolean } = {},
): Promise<string> {
  return seedOidcWorkload(testEnv, {
    provider: 'github',
    claims,
    subjectOwnerId: identity.ownerId,
    subjectId: identity.repositoryId,
    audience,
    ...options,
  });
}

describe('OIDC publish exchange with workloads', () => {
  const githubIssuer = 'https://token.actions.githubusercontent.com';
  const now = 1_900_000_000;

  /**
   * Signs a GitHub Actions token for a repository with unique immutable ids.
   */
  async function githubToken(
    fixture: JwksFixture,
    identity: { repository: string; ownerId: string; repositoryId: string },
    extra: ClaimMap = {},
  ): Promise<string> {
    return signJwt(fixture, {
      iss: fixture.issuer,
      sub: `repo:${identity.repository}:ref:refs/heads/main`,
      aud: audience,
      exp: now + 300,
      iat: now - 30,
      jti: `jwt-${crypto.randomUUID()}`,
      repository: identity.repository,
      repository_id: identity.repositoryId,
      repository_owner_id: identity.ownerId,
      workflow_ref: `${identity.repository}/.github/workflows/publish.yml@refs/heads/main`,
      ...extra,
    });
  }

  it('authorizes an existing scoped package through an active organization publish grant', async () => {
    const slug = `wl-org-${crypto.randomUUID()}`;
    const organizationId = await seedOrganizationRow(slug);
    const packageName = `@${slug}/lib`;
    await seedPackage(packageName);
    const fixture = await createEs256Fixture(githubIssuer);
    const identity = uniqueIdentity('org-grant');
    const workloadId = await seedGithubWorkload(identity);
    const grantId = await seedOidcWorkloadGrant(testEnv, { workloadId, organizationId });
    const input = { packageName, nowSeconds: now, fetchJwks: createMockOidcFetch(fixture) };
    const exchanged = await exchangeOutcome(exchangeEnv, {
      ...input,
      bearerToken: await githubToken(fixture, identity),
    });
    if (!exchanged.ok) {
      throw new Error(exchanged.message);
    }

    const tokenRow = await tokenForSecret(exchanged.response.token);
    await expect(scopesForToken(tokenRow!.id)).resolves.toEqual([
      { entity: 'package', action: 'publish', target: packageName },
      { entity: 'package', action: 'read', target: packageName },
      { entity: 'package', action: 'stage', target: packageName },
    ]);
    const success = await registryEventForPackage(packageName, 'npm.oidc.exchange.success');
    expect(decodeJsonRecord(success?.payloadJson ?? '{}')).toMatchObject({
      workloadIds: [workloadId],
      grantIds: [grantId],
    });

    await testEnv.DB.prepare("UPDATE npm_organizations SET status = 'archived' WHERE id = ?")
      .bind(organizationId)
      .run();
    await expect(
      exchangeOutcome(exchangeEnv, { ...input, bearerToken: await githubToken(fixture, identity) }),
    ).resolves.toMatchObject({ ok: false, status: 401 });
    await expectOidcFailureAudit(packageName, {
      reason: 'no_publish_grant',
      workloadIds: [workloadId],
    });
  });

  it('does not publish with a read grant', async () => {
    const packageName = `pkg-wl-read-${crypto.randomUUID()}`;
    await seedPackage(packageName);
    const fixture = await createEs256Fixture(githubIssuer);
    const identity = uniqueIdentity('read-grant');
    const workloadId = await seedGithubWorkload(identity);
    await seedOidcWorkloadGrant(testEnv, { workloadId, packageName, permission: 'read' });

    await expect(
      exchangeOutcome(exchangeEnv, {
        packageName,
        bearerToken: await githubToken(fixture, identity),
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }),
    ).resolves.toEqual({
      ok: false,
      status: 401,
      message: 'OIDC token exchange error - unauthorized',
    });
    await expect(countOidcTokensForPackage(packageName)).resolves.toBe(0);
    await expectOidcFailureAudit(packageName, {
      provider: 'github',
      reason: 'no_publish_grant',
      workloadIds: [workloadId],
      grantIds: [],
    });
  });

  it('mints a stage-only session for a stage-only publish grant', async () => {
    const packageName = `pkg-wl-stage-${crypto.randomUUID()}`;
    await seedPackage(packageName);
    const fixture = await createEs256Fixture(githubIssuer);
    const identity = uniqueIdentity('stage-only');
    const workloadId = await seedGithubWorkload(identity);
    await seedOidcWorkloadGrant(testEnv, {
      workloadId,
      packageName,
      allowPublish: false,
      allowStage: true,
    });

    const exchanged = await exchangeOutcome(exchangeEnv, {
      packageName,
      bearerToken: await githubToken(fixture, identity),
      nowSeconds: now,
      fetchJwks: createMockOidcFetch(fixture),
    });
    if (!exchanged.ok) {
      throw new Error(exchanged.message);
    }

    const tokenRow = await tokenForSecret(exchanged.response.token);
    await expect(scopesForToken(tokenRow!.id)).resolves.toEqual([
      { entity: 'package', action: 'read', target: packageName },
      { entity: 'package', action: 'stage', target: packageName },
    ]);
  });

  it('unions the npm actions of every matching workload and links all of them', async () => {
    const packageName = `pkg-wl-union-${crypto.randomUUID()}`;
    await seedPackage(packageName);
    const fixture = await createEs256Fixture(githubIssuer);
    const identity = uniqueIdentity('union');
    const pinned = await seedGithubWorkload(identity, {
      repository: identity.repository,
      workflow_ref: { file: 'publish.yml' },
    });
    const broad = await seedGithubWorkload(identity);
    const unrelated = await seedGithubWorkload(identity, {
      repository: identity.repository,
      workflow_ref: { file: 'other.yml' },
    });
    const publishGrant = await seedOidcWorkloadGrant(testEnv, {
      workloadId: pinned,
      packageName,
      allowPublish: true,
      allowStage: false,
    });
    const distTagGrant = await seedOidcWorkloadGrant(testEnv, {
      workloadId: broad,
      packageName,
      allowPublish: false,
      allowStage: false,
      allowDistTag: true,
    });
    await seedOidcWorkloadGrant(testEnv, { workloadId: unrelated, packageName, allowStage: true });

    const exchanged = await exchangeOutcome(exchangeEnv, {
      packageName,
      bearerToken: await githubToken(fixture, identity),
      nowSeconds: now,
      fetchJwks: createMockOidcFetch(fixture),
    });
    if (!exchanged.ok) {
      throw new Error(exchanged.message);
    }

    const tokenRow = await tokenForSecret(exchanged.response.token);
    await expect(scopesForToken(tokenRow!.id)).resolves.toEqual([
      { entity: 'package', action: 'dist_tag', target: packageName },
      { entity: 'package', action: 'publish', target: packageName },
      { entity: 'package', action: 'read', target: packageName },
    ]);
    await expect(linkedWorkloads(tokenRow!.id)).resolves.toEqual([pinned, broad].toSorted());
    await expect(lastExchangedAt(unrelated)).resolves.toBeNull();
    const payload = decodeUnionAuditPayload(
      (await registryEventForPackage(packageName, 'npm.oidc.exchange.success'))?.payloadJson ??
        '{}',
    );
    expect(payload).toMatchObject({ actions: ['publish', 'dist_tag'] });
    expect(payload.workloadIds.toSorted()).toEqual([pinned, broad].toSorted());
    expect(payload.grantIds.toSorted()).toEqual([publishGrant, distTagGrant].toSorted());
  });

  it('never publishes with a Vercel token', async () => {
    const packageName = `pkg-wl-vercel-${crypto.randomUUID()}`;
    await seedPackage(packageName);
    const fixture = await createEs256Fixture('https://oidc.vercel.com/acme');
    const projectId = `prj_${crypto.randomUUID().replaceAll('-', '')}`;
    const workloadId = await seedOidcWorkload(testEnv, {
      provider: 'vercel',
      claims: { owner_id: 'team_acme', project_id: projectId, environments: ['production'] },
      subjectOwnerId: 'team_acme',
      subjectId: projectId,
      audience,
    });
    await seedOidcWorkloadGrant(testEnv, { workloadId, packageName });
    const bearerToken = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'owner:acme:project:web:environment:production',
      aud: audience,
      exp: now + 300,
      iat: now - 30,
      owner_id: 'team_acme',
      project_id: projectId,
      environment: 'production',
    });
    await expect(
      exchangeOutcome(exchangeEnv, {
        packageName,
        bearerToken,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }),
    ).resolves.toMatchObject({ ok: false, status: 401 });
    await expectOidcFailureAudit(packageName, {
      provider: 'vercel',
      reason: 'provider_cannot_publish',
      workloadIds: [],
      hasJti: false,
    });
  });

  it('ignores disabled workloads', async () => {
    const packageName = `pkg-wl-disabled-${crypto.randomUUID()}`;
    await seedPackage(packageName);
    const fixture = await createEs256Fixture(githubIssuer);
    const identity = uniqueIdentity('disabled');
    const workloadId = await seedGithubWorkload(identity, undefined, { enabled: false });
    await seedOidcWorkloadGrant(testEnv, { workloadId, packageName });

    await expect(
      exchangeOutcome(exchangeEnv, {
        packageName,
        bearerToken: await githubToken(fixture, identity),
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }),
    ).resolves.toMatchObject({ ok: false, status: 401 });
    await expectOidcFailureAudit(packageName, { reason: 'no_matching_workload', workloadIds: [] });
  });

  it('answers the generic 401 and writes nothing when the workload is disabled before the session is persisted', async () => {
    const packageName = `pkg-wl-race-${crypto.randomUUID()}`;
    await seedPackage(packageName);
    const fixture = await createEs256Fixture(githubIssuer);
    const identity = uniqueIdentity('race');
    const workloadId = await seedGithubWorkload(identity);
    const grantId = await seedOidcWorkloadGrant(testEnv, { workloadId, packageName });

    const result = await runRegistry(
      exchangeEnv,
      exchangeOidcTokenForPackageToken({
        packageName,
        bearerToken: await githubToken(fixture, identity),
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }).pipe(
        Effect.map((response) => ({ ok: true as const, response })),
        Effect.catchTag('OidcExchangeError', (error) =>
          Effect.succeed({ ok: false as const, status: error.status, message: error.message }),
        ),
        // An administrator disables the workload after the exchange matched it
        // and loaded its grants, right before the session batch runs.
        Effect.provide(
          databaseRunningBeforePersist(testEnv.DB, () =>
            testEnv.DB.prepare('UPDATE workloads SET enabled = 0 WHERE id = ?')
              .bind(workloadId)
              .run(),
          ),
        ),
      ),
    );
    expect(result).toEqual({
      ok: false,
      status: 401,
      message: 'OIDC token exchange error - unauthorized',
    });
    await expect(countOidcTokensForPackage(packageName)).resolves.toBe(0);
    await expect(countTokenScopesForPackage(packageName)).resolves.toBe(0);
    await expect(sessionLinkCount(workloadId)).resolves.toBe(0);
    await expect(
      registryEventForPackage(packageName, 'npm.oidc.exchange.success'),
    ).resolves.toBeNull();
    await expectOidcFailureAudit(packageName, {
      provider: 'github',
      workloadIds: [workloadId],
      grantIds: [grantId],
      reason: 'authorization_changed',
    });
  });
});

describe('OIDC JWT verification', () => {
  it('rejects unsupported issuers before fetching discovery metadata', async () => {
    const now = 1_900_000_000;
    const fixture = await createEs256Fixture('https://issuer.example.test');
    let fetchCalled = false;
    const token = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'subject',
      aud: audience,
      exp: now + 300,
    });
    await expect(
      verifyOutcome(token, {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks: () => {
          fetchCalled = true;
          throw new Error('unsupported issuer must not fetch discovery metadata');
        },
      }),
    ).resolves.toEqual({ ok: false, reason: 'unsupported issuer' });
    expect(fetchCalled).toBe(false);
  });

  it('rejects a token issued in the future beyond clock skew', async () => {
    const now = 1_900_000_000;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    const token = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/registry',
      aud: audience,
      exp: now + 300,
      iat: now + 61,
      jti: 'jwt-id-future-issued-at',
    });
    await expect(
      verifyOutcome(token, {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }),
    ).resolves.toEqual({ ok: false, reason: 'future issued at' });
  });

  it('rejects a GitHub token without a JWT id', async () => {
    const now = 1_900_000_000;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    const token = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/registry',
      aud: audience,
      exp: now + 300,
    });
    await expect(
      verifyOutcome(token, {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }),
    ).resolves.toEqual({ ok: false, reason: 'missing jwt id' });
  });

  it('rejects an invalid JWT id', async () => {
    const now = 1_900_000_000;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    const token = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/registry',
      aud: audience,
      exp: now + 300,
      jti: '',
    });
    await expect(
      verifyOutcome(token, {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }),
    ).resolves.toEqual({ ok: false, reason: 'invalid jwt id' });
  });

  it('rejects tokens from unsupported issuers', async () => {
    const now = 1_900_000_000;
    const fixture = await createEs256Fixture(
      'https://oidc.circleci.com/org/not-an-organization-id',
    );
    const token = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'org/not-an-organization-id/project/registry/user/test',
      aud: audience,
      exp: now + 300,
    });
    await expect(
      verifyOutcome(token, {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }),
    ).resolves.toEqual({ ok: false, reason: 'unsupported issuer' });
  });

  it('rejects a JWKS URI outside the provider issuer origin', async () => {
    const now = 1_900_000_000;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    const token = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/registry',
      aud: audience,
      exp: now + 300,
      jti: 'jwt-id-external-jwks',
    });
    await expect(
      verifyOutcome(token, {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture, {
          jwksUri: 'https://keys.example.test/.well-known/jwks',
        }),
      }),
    ).resolves.toEqual({ ok: false, reason: 'signing key unavailable' });
  });

  it('rejects a token with a missing key id', async () => {
    const now = 1_900_000_000;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    const token = await signJwt(
      fixture,
      {
        iss: fixture.issuer,
        sub: 'repo:tarlane-dev/registry',
        aud: audience,
        exp: now + 300,
        jti: 'jwt-id-missing-kid',
      },
      { kid: undefined },
    );
    await expect(
      verifyOutcome(token, {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }),
    ).resolves.toEqual({ ok: false, reason: 'missing key id' });
  });

  it('rejects a token with the wrong key id', async () => {
    const now = 1_900_000_000;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    const token = await signJwt(
      fixture,
      {
        iss: fixture.issuer,
        sub: 'repo:tarlane-dev/registry',
        aud: audience,
        exp: now + 300,
        jti: 'jwt-id-wrong-kid',
      },
      { kid: 'unknown-key' },
    );
    await expect(
      verifyOutcome(token, {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }),
    ).resolves.toEqual({ ok: false, reason: 'signing key unavailable' });
  });

  it('rejects unsupported JWT algorithms', async () => {
    const now = 1_900_000_000;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    const token = await signJwt(
      fixture,
      {
        iss: fixture.issuer,
        sub: 'repo:tarlane-dev/registry',
        aud: audience,
        exp: now + 300,
        jti: 'jwt-id-unsupported-alg',
      },
      { alg: 'HS256' },
    );
    await expect(
      verifyOutcome(token, {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }),
    ).resolves.toEqual({ ok: false, reason: 'unsupported algorithm' });
  });

  it('rejects an invalid signature', async () => {
    const now = 1_900_000_000;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    const token = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/registry',
      aud: audience,
      exp: now + 300,
      jti: 'jwt-id-invalid-signature',
    });
    const parts = token.split('.');
    const signature = parts[2] ?? '';
    const signatureBytes = base64UrlDecode(signature);
    signatureBytes[0] = (signatureBytes[0] ?? 0) ^ 1;
    const tamperedSignature = base64UrlEncode(signatureBytes);
    const tamperedToken = `${parts[0]}.${parts[1]}.${tamperedSignature}`;
    await expect(
      verifyOutcome(tamperedToken, {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }),
    ).resolves.toEqual({ ok: false, reason: 'invalid signature' });
  });

  it('rejects a JWK with a mismatched algorithm', async () => {
    const now = 1_900_000_000;
    const fixture = await createEs256Fixture('https://token.actions.githubusercontent.com');
    const token = await signJwt(fixture, {
      iss: fixture.issuer,
      sub: 'repo:tarlane-dev/registry',
      aud: audience,
      exp: now + 300,
      jti: 'jwt-id-mismatched-jwk-alg',
    });
    await expect(
      verifyOutcome(token, {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch({
          ...fixture,
          publicJwk: { ...fixture.publicJwk, alg: 'RS256' },
        }),
      }),
    ).resolves.toEqual({ ok: false, reason: 'signing key unavailable' });
  });
});

function assertCryptoKeyPair(value: CryptoKey | CryptoKeyPair): CryptoKeyPair {
  if ('privateKey' in value && 'publicKey' in value) {
    return value;
  }

  throw new Error('expected CryptoKeyPair');
}

async function exportJwk(key: CryptoKey): Promise<JsonRecord> {
  const exported = await crypto.subtle.exportKey('jwk', key);
  if (!isJsonRecord(exported)) {
    throw new Error('expected JSON JWK');
  }

  return exported;
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }

  if (input instanceof URL) {
    return input.href;
  }

  return input.url;
}

async function createEs256Fixture(issuer: string): Promise<JwksFixture> {
  const kid = `kid-${crypto.randomUUID()}`;
  const keyPair = assertCryptoKeyPair(
    await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ]),
  );
  const publicJwk = await exportJwk(keyPair.publicKey);
  return {
    issuer,
    kid,
    privateKey: keyPair.privateKey,
    publicJwk: { ...publicJwk, kid, alg: 'ES256', use: 'sig' },
  };
}

async function signJwt(
  fixture: JwksFixture,
  claims: ClaimMap,
  headerOverrides: { alg?: string; kid?: string | undefined } = {},
): Promise<string> {
  const kid =
    headerOverrides.kid === undefined && 'kid' in headerOverrides
      ? {}
      : { kid: headerOverrides.kid ?? fixture.kid };
  const encodedHeader = base64UrlEncodeJson({
    typ: 'JWT',
    alg: headerOverrides.alg ?? 'ES256',
    ...kid,
  });
  const encodedPayload = base64UrlEncodeJson(claims);
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    fixture.privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

function createMockOidcFetch(
  fixture: JwksFixture,
  options: { jwksUri?: string } = {},
): typeof fetch {
  return async (url: RequestInfo | URL) => {
    const href = requestUrl(url);
    const jwksUri = options.jwksUri ?? `${fixture.issuer}/.well-known/jwks`;
    // Vercel issuers have no discovery: every team issuer uses the global JWKS.
    if (
      href === 'https://oidc.vercel.com/.well-known/jwks' &&
      fixture.issuer.startsWith('https://oidc.vercel.com')
    ) {
      return Response.json({ keys: [fixture.publicJwk] });
    }

    if (href === `${fixture.issuer}/.well-known/openid-configuration`) {
      return Response.json({ jwks_uri: jwksUri });
    }

    if (href === jwksUri) {
      return Response.json({ keys: [fixture.publicJwk] });
    }

    return new Response('not found', { status: 404 });
  };
}

function base64UrlEncodeJson(value: unknown): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function base64UrlDecode(value: string): Uint8Array {
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

async function seedPackage(packageName: string): Promise<void> {
  await testEnv.DB.prepare(
    `
      INSERT INTO npm_packages (
        name,
        normalized_name,
        scope
      )
      VALUES (?, ?, ?)
    `,
  )
    .bind(
      packageName,
      packageName.toLowerCase(),
      packageName.startsWith('@') ? packageName.split('/')[0] : null,
    )
    .run();
}

/**
 * Seeds what used to be a trusted publisher: a workload with the identity (reused when one exists)
 * and a direct publish grant on the package.
 */
async function seedTrustedPublisher(input: {
  id?: string;
  packageName: string;
  provider: 'github' | 'gitlab' | 'circleci' | 'vercel';
  claims: WorkloadClaimsInput;
  audience?: string;
  repositoryId?: string | null;
  repositoryOwnerId?: string | null;
  permission?: 'read' | 'publish';
  allowPublish?: boolean;
  allowStage?: boolean;
  allowDistTag?: boolean;
  enabled?: boolean;
}): Promise<{ grantId: string; workloadId: string }> {
  const workloadInput: Parameters<typeof seedOidcWorkload>[1] = {
    provider: input.provider,
    claims: input.claims,
    audience: input.audience ?? audience,
    subjectOwnerId: input.repositoryOwnerId ?? '456',
    subjectId: input.repositoryId ?? '123',
  };
  if (input.enabled !== undefined) {
    workloadInput.enabled = input.enabled;
  }

  const workloadId = await findOrSeedWorkload(workloadInput);
  const grantInput: Parameters<typeof seedOidcWorkloadGrant>[1] = {
    workloadId,
    packageName: input.packageName,
  };
  if (input.id !== undefined) {
    grantInput.id = input.id;
  }

  if (input.permission !== undefined) {
    grantInput.permission = input.permission;
  }

  if (input.allowPublish !== undefined) {
    grantInput.allowPublish = input.allowPublish;
  }

  if (input.allowStage !== undefined) {
    grantInput.allowStage = input.allowStage;
  }

  if (input.allowDistTag !== undefined) {
    grantInput.allowDistTag = input.allowDistTag;
  }

  const grantId = await seedOidcWorkloadGrant(testEnv, grantInput);
  return { grantId, workloadId };
}

/**
 * Returns the workload with an identity, seeding it when missing.
 */
async function findOrSeedWorkload(input: Parameters<typeof seedOidcWorkload>[1]): Promise<string> {
  const existing = await testEnv.DB.prepare(
    `
      SELECT id FROM workloads
      WHERE provider = ? AND audience = ? AND subject_owner_id = ? AND subject_id = ? AND claims_json = ?
    `,
  )
    .bind(
      input.provider,
      input.audience,
      input.subjectOwnerId,
      input.subjectId,
      JSON.stringify(input.claims),
    )
    .first<{ id: string }>();
  return existing?.id ?? seedOidcWorkload(testEnv, input);
}

/**
 * Database service that runs `beforePersist` right before the OIDC session batch, as a concurrent
 * dashboard or `npm trust` change would.
 */
function databaseRunningBeforePersist(
  binding: D1Database,
  beforePersist: () => Promise<D1Result | void>,
) {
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
 * Counts the OIDC session links of a workload.
 */
async function sessionLinkCount(workloadId: string): Promise<number> {
  const row = await testEnv.DB.prepare(
    'SELECT count(*) AS count FROM npm_oidc_session_workloads WHERE workload_id = ?',
  )
    .bind(workloadId)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

async function linkedWorkloads(tokenId: string): Promise<Array<string>> {
  const result = await testEnv.DB.prepare(
    'SELECT workload_id AS workloadId FROM npm_oidc_session_workloads WHERE token_id = ? ORDER BY workload_id',
  )
    .bind(tokenId)
    .all<{ workloadId: string }>();
  return result.results.map((row) => row.workloadId);
}

async function lastExchangedAt(workloadId: string): Promise<number | null> {
  const row = await testEnv.DB.prepare(
    'SELECT last_exchanged_at AS lastExchangedAt FROM workloads WHERE id = ?',
  )
    .bind(workloadId)
    .first<{ lastExchangedAt: number | null }>();
  return row?.lastExchangedAt ?? null;
}

async function seedOrganizationRow(
  slug: string,
  status: 'active' | 'archived' = 'active',
): Promise<string> {
  const id = `org_${crypto.randomUUID().replaceAll('-', '').slice(0, 21)}`;
  await testEnv.DB.prepare(
    'INSERT INTO npm_organizations (id, slug, scope, display_name, status) VALUES (?, ?, ?, ?, ?)',
  )
    .bind(id, slug, `@${slug}`, slug, status)
    .run();
  return id;
}

async function tokenForSecret(secret: string): Promise<{
  id: string;
  kind: string;
  readonly: number;
  expiresAt: number;
} | null> {
  const { hashTokenSecret, tokenPrefixForSecret } = await import('@tarlane/credentials');
  return testEnv.DB.prepare(
    `
      SELECT
        id,
        kind,
        readonly,
        expires_at AS expiresAt
      FROM npm_tokens
      WHERE token_prefix = ?
        AND token_hash = ?
    `,
  )
    .bind(tokenPrefixForSecret(secret), await hashTokenSecret(secret))
    .first<{
      id: string;
      kind: string;
      readonly: number;
      expiresAt: number;
    }>();
}

async function scopesForToken(
  tokenId: string,
): Promise<Array<{ entity: string; action: string; target: string }>> {
  const result = await testEnv.DB.prepare(
    `
      SELECT
        entity,
        action,
        target
      FROM npm_token_scopes
      WHERE token_id = ?
      ORDER BY action
    `,
  )
    .bind(tokenId)
    .all<{ entity: string; action: string; target: string }>();
  return result.results;
}

async function registryEventForPackage(
  packageName: string,
  eventType: string,
): Promise<{
  eventType: string;
  packageName: string | null;
  version: string | null;
  tokenId: string | null;
  actor: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  payloadJson: string;
} | null> {
  return testEnv.DB.prepare(
    `
      SELECT
        event_type AS eventType,
        artifact_name AS packageName,
        artifact_reference AS version,
        actor_token_id AS tokenId,
        actor_label AS actor,
        ip_address AS ipAddress,
        user_agent AS userAgent,
        payload_json AS payloadJson
      FROM audit_logs
      WHERE artifact_name = ?
        AND event_type = ?
      ORDER BY created_at DESC
      LIMIT 1
    `,
  )
    .bind(packageName, eventType)
    .first<{
      eventType: string;
      packageName: string | null;
      version: string | null;
      tokenId: string | null;
      actor: string | null;
      ipAddress: string | null;
      userAgent: string | null;
      payloadJson: string;
    }>();
}

/**
 * Asserts no failure audit row was written: tokens rejected before their signature is verified are
 * only logged.
 */
async function expectNoOidcFailureAudit(packageName: string): Promise<void> {
  await expect(
    registryEventForPackage(packageName, 'npm.oidc.exchange.failure'),
  ).resolves.toBeNull();
}

async function expectOidcFailureAudit(
  packageName: string,
  expectedPayload: ExpectedFailureAudit,
): Promise<JsonRecord> {
  const event = await registryEventForPackage(packageName, 'npm.oidc.exchange.failure');
  expect(event).toMatchObject({
    eventType: 'npm.oidc.exchange.failure',
    packageName,
    tokenId: null,
    ipAddress: null,
    userAgent: null,
  });
  const payload = decodeJsonRecord(event?.payloadJson ?? '{}');
  expect(payload).toMatchObject(expectedPayload);
  return payload;
}

function createDbThatFailsOnTokenScopeInsert(db: D1Database): D1Database {
  return createDbThatFailsOnTableInsert(db, 'npm_token_scopes');
}

function createDbThatFailsOnTokenInsert(db: D1Database): D1Database {
  return createDbThatFailsOnTableInsert(db, 'npm_tokens');
}

const failingStatements = new WeakSet();

function createDbThatFailsOnTableInsert(db: D1Database, tableName: string): D1Database {
  return new Proxy(db, {
    get(target, property) {
      if (property === 'batch') {
        // Session rows are written in one batch; D1 batches are atomic.
        return (statements: Array<D1PreparedStatement>) =>
          statements.some((statement) => failingStatements.has(statement))
            ? Promise.reject(new Error('forced insert failure'))
            : target.batch(statements);
      }

      if (property === 'prepare') {
        return (query: string) => {
          const statement = target.prepare(query);

          if (!new RegExp(`insert\\s+into\\s+"?${tableName}"?`, 'i').test(query)) {
            return statement;
          }

          return statementThatFailsOnRun(statement);
        };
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

function statementThatFailsOnRun(statement: D1PreparedStatement): D1PreparedStatement {
  const failing = new Proxy(statement, {
    get(statementTarget, statementProperty) {
      if (statementProperty === 'bind') {
        return (...values: Array<unknown>) =>
          statementThatFailsOnRun(statementTarget.bind(...values));
      }

      if (statementProperty === 'run') {
        return () => Promise.reject(new Error('forced insert failure'));
      }

      if (statementProperty === 'first') {
        return statementTarget.first.bind(statementTarget);
      }

      if (statementProperty === 'all') {
        return statementTarget.all.bind(statementTarget);
      }

      if (statementProperty === 'raw') {
        return statementTarget.raw.bind(statementTarget);
      }

      return undefined;
    },
  });
  failingStatements.add(failing);
  return failing;
}

async function countOidcTokensForPackage(packageName: string): Promise<number> {
  const row = await testEnv.DB.prepare(
    `
      SELECT count(*) AS count
      FROM npm_tokens
      WHERE kind = 'oidc_session'
        AND name = ?
    `,
  )
    .bind(`OIDC trusted publishing session for ${packageName}`)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

async function countTokenScopesForPackage(packageName: string): Promise<number> {
  const row = await testEnv.DB.prepare(
    `
      SELECT count(*) AS count
      FROM npm_token_scopes
      WHERE entity = 'package'
        AND target = ?
    `,
  )
    .bind(packageName)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

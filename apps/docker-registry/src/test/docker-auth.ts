import { hashTokenSecret, maskTokenSecret, tokenPrefixForSecret } from '@tarlane/credentials';
import { applyD1Migrations, createExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';

import type { Env } from '../env.ts';

import { createApp } from '../app.ts';
import { issueBearerToken } from '../auth/bearer.ts';
import { runDocker } from '../test/run.ts';

/**
 * Test Env shape.
 */
export type TestEnv = typeof env &
  Env & {
    TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
  };

/**
 * Seeded Docker Credential shape.
 */
export type SeededDockerCredential = {
  /**
   * Id value.
   */
  id: string;

  /**
   * Secret value.
   */
  secret: string;

  /**
   * Owner user id.
   */
  ownerUserId: string;
};

/**
 * Checks that the Workers test environment carries the D1 migrations binding.
 */
function isTestEnv(value: typeof env): value is TestEnv {
  return 'TEST_MIGRATIONS' in value;
}

/**
 * Resolves the typed test environment from `cloudflare:workers`.
 */
function resolveTestEnv(): TestEnv {
  if (!isTestEnv(env)) {
    throw new Error('TEST_MIGRATIONS binding is required in docker-registry tests');
  }

  return env;
}

/**
 * Random 32 hex characters: a UUID with its dashes removed.
 */
function randomHex(): string {
  return crypto.randomUUID().replaceAll('-', '');
}

/**
 * Builds an `ExecutionContext` that records `waitUntil` promises into `background`.
 */
function makeRecordingExecutionContext(background: Array<Promise<unknown>>): ExecutionContext {
  const base = createExecutionContext();
  return {
    waitUntil: (promise: Promise<unknown>) => {
      background.push(promise);
    },
    passThroughOnException: () => undefined,
    exports: base.exports,
    props: base.props,
    tracing: base.tracing,
    mapVirtualHost: (fetcher, port) => base.mapVirtualHost(fetcher, port),
    abort: (reason?: unknown) => base.abort(reason),
  };
}

/**
 * Test Env.
 */
export const testEnv: TestEnv = resolveTestEnv();

/**
 * Apply Docker Test Migrations.
 */
export async function applyDockerTestMigrations() {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
}

/**
 * Seed Docker Credential.
 */
export async function seedDockerCredential(
  name: string,
  options: {
    kind?: 'admin' | 'automation' | 'temporary';
    scopes?: Array<{
      entity?: 'repository' | 'registry';
      action: 'pull' | 'push' | 'delete' | 'catalog' | 'admin';
      target: string;
    }>;
    expiresAt?: number;
    revokedAt?: number;
    cidrWhitelistJson?: string;
    ownerRole?: 'admin' | 'member' | null;
  } = {},
): Promise<SeededDockerCredential> {
  const id = `docker-credential-${crypto.randomUUID()}`;
  const ownerUserId = `docker-owner-${crypto.randomUUID()}`;
  const secret = `dck_${randomHex()}${randomHex()}`;

  const ownerless = options.ownerRole === null;
  if (!ownerless) {
    await testEnv.DB.prepare('INSERT INTO users (id, email, role) VALUES (?, ?, ?)')
      .bind(ownerUserId, `${ownerUserId}@example.com`, options.ownerRole ?? 'admin')
      .run();
  }

  await testEnv.DB.prepare(
    `
      INSERT INTO docker_credentials (
        id,
        name,
        token_prefix,
        token_hash,
        token_mask,
        owner_user_id,
        kind,
        cidr_whitelist_json,
        expires_at,
        revoked_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
  )
    .bind(
      id,
      name,
      tokenPrefixForSecret(secret),
      await hashTokenSecret(secret),
      maskTokenSecret(secret),
      ownerless ? null : ownerUserId,
      options.kind ?? 'automation',
      options.cidrWhitelistJson ?? '[]',
      options.expiresAt ?? null,
      options.revokedAt ?? null,
    )
    .run();

  const scopes = options.scopes ?? [];
  if (scopes.length > 0) {
    await testEnv.DB.batch(
      scopes.map((scope) =>
        testEnv.DB.prepare(
          `
            INSERT INTO docker_credential_scopes (credential_id, entity, action, target)
            VALUES (?, ?, ?, ?)
          `,
        ).bind(id, scope.entity ?? 'repository', scope.action, scope.target),
      ),
    );
  }

  return { id, secret, ownerUserId };
}

/**
 * Seeds a repository or namespace grant for a user.
 */
export async function seedRepositoryGrant(
  userId: string,
  target: { repository: string } | { namespace: string },
  role: 'maintainer' | 'owner' = 'maintainer',
): Promise<string> {
  const id = `docker-grant-${crypto.randomUUID()}`;
  if ('repository' in target) {
    await testEnv.DB.prepare(
      'INSERT OR IGNORE INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
    )
      .bind(target.repository, target.repository)
      .run();
  }

  await testEnv.DB.prepare(
    'INSERT INTO docker_repository_grants (id, user_id, repository_name, namespace, role) VALUES (?, ?, ?, ?, ?)',
  )
    .bind(
      id,
      userId,
      'repository' in target ? target.repository : null,
      'namespace' in target ? target.namespace : null,
      role,
    )
    .run();
  return id;
}

/**
 * Removes a seeded grant.
 */
export async function removeRepositoryGrant(id: string): Promise<void> {
  await testEnv.DB.prepare('DELETE FROM docker_repository_grants WHERE id = ?').bind(id).run();
}

/**
 * Fetch Docker.
 *
 * Pass `background` to collect the promises registered with `waitUntil`, so a test can await the
 * work that outlives the response.
 */
export function fetchDocker(
  path: string,
  init?: RequestInit,
  envOverrides: Partial<Env> = {},
  background?: Array<Promise<unknown>>,
): Promise<Response> {
  return Promise.resolve(
    createApp().fetch(
      new Request(`http://localhost${path}`, init),
      {
        ...testEnv,
        DOCKER_REQUIRE_AUTH: 'true',
        DOCKER_REGISTRY_PUBLIC_URL: 'https://docker.example.test',
        DOCKER_REGISTRY_SERVICE: 'docker.example.test',
        DOCKER_BEARER_TTL_SECONDS: '900',
        ...envOverrides,
      },
      background === undefined ? undefined : makeRecordingExecutionContext(background),
    ),
  );
}

/**
 * Docker Bearer Header.
 */
export async function dockerBearerHeader(
  credential: SeededDockerCredential,
  scopes: Array<string>,
): Promise<Record<string, string>> {
  const issued = await runDocker(testEnv, issueBearerToken(credential.id, scopes));
  return { Authorization: `Bearer ${issued.token}` };
}

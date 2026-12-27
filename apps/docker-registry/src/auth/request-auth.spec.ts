import { Effect } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';

import type { Env } from '../env.ts';
import type { RequestAuth } from './request-auth.ts';

import { createApp } from '../app.ts';
import {
  applyDockerTestMigrations,
  dockerBearerHeader,
  seedDockerCredential,
  seedRepositoryGrant,
  testEnv,
} from '../test/docker-auth.ts';
import { runDocker } from '../test/run.ts';
import { makeRequestAuth } from './request-auth.ts';

type CountingEnvResult = {
  env: Env;
  counts: { sessions: number; grants: number };
};

/**
 * Wraps `env.DB` so statements are counted by table and the first `failures` statements that touch
 * bearer sessions reject.
 */
function countingEnv(failures = 0): CountingEnvResult {
  const counts = { sessions: 0, grants: 0 };
  let remainingFailures = failures;
  const db = new Proxy(testEnv.DB, {
    get(target, property) {
      if (property === 'prepare') {
        return (query: string) => {
          if (query.includes('docker_repository_grants')) {
            counts.grants += 1;
          }

          if (query.includes('docker_bearer_sessions')) {
            counts.sessions += 1;
            if (remainingFailures > 0) {
              remainingFailures -= 1;
              throw new Error('d1 is down');
            }
          }

          return target.prepare(query);
        };
      }

      if (property === 'batch') {
        return target.batch.bind(target);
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
  return { env: { ...testEnv, DB: db }, counts };
}

/**
 * Runs `use` with the `RequestAuth` of a request carrying the given headers.
 */
function withAuth<A, E>(
  env: Env,
  headers: Record<string, string>,
  use: (auth: RequestAuth['Service']) => Effect.Effect<A, E>,
) {
  return runDocker(
    env,
    Effect.gen(function* () {
      const auth = yield* makeRequestAuth(new Request('http://localhost/v2/', { headers }));
      return yield* use(auth);
    }),
  );
}

describe('RequestAuth', () => {
  beforeAll(applyDockerTestMigrations);

  it('authenticates the bearer once per request, however often it is asked', async () => {
    const credential = await seedDockerCredential('request-auth-once', {
      scopes: [{ action: 'pull', target: 'team/request-auth' }],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/request-auth:pull']);
    const { env, counts } = countingEnv();
    const results = await withAuth(env, headers, (auth) =>
      Effect.all([auth.bearer, auth.bearer, auth.bearer], { concurrency: 1 }),
    );
    expect(results.map((bearer) => bearer?.credentialId)).toEqual([
      credential.id,
      credential.id,
      credential.id,
    ]);
    expect(counts.sessions).toBe(1);
  });

  it('remembers a request without a valid bearer as null without asking again', async () => {
    const { env, counts } = countingEnv();
    const results = await withAuth(env, { Authorization: 'Bearer dbr_unknown' }, (auth) =>
      Effect.all([auth.bearer, auth.bearer], { concurrency: 1 }),
    );
    expect(results).toEqual([null, null]);
    expect(counts.sessions).toBe(1);
  });

  it('does not remember a failed lookup, so the next call retries', async () => {
    const credential = await seedDockerCredential('request-auth-retry', {
      scopes: [{ action: 'pull', target: 'team/request-auth-retry' }],
    });
    const headers = await dockerBearerHeader(credential, [
      'repository:team/request-auth-retry:pull',
    ]);
    const { env, counts } = countingEnv(1);
    const outcome = await withAuth(env, headers, (auth) =>
      Effect.gen(function* () {
        const first = yield* Effect.flip(auth.bearer);
        const second = yield* auth.bearer;
        const third = yield* auth.bearer;
        return { first, second, third };
      }),
    );
    expect(outcome.first).toMatchObject({ _tag: 'DatabaseError' });
    expect(outcome.second?.credentialId).toBe(credential.id);
    expect(outcome.third?.credentialId).toBe(credential.id);
    expect(counts.sessions).toBe(2);
  });

  it('loads the owner grants once and shares the bearer lookup', async () => {
    const credential = await seedDockerCredential('request-auth-grants', {
      ownerRole: 'member',
      scopes: [{ action: 'pull', target: 'team/granted' }],
    });
    await seedRepositoryGrant(credential.ownerUserId, { repository: 'team/granted' });
    const headers = await dockerBearerHeader(credential, ['repository:team/granted:pull']);
    const { env, counts } = countingEnv();
    const grants = await withAuth(env, headers, (auth) =>
      Effect.all([auth.memberGrants, auth.memberGrants, auth.bearer], { concurrency: 1 }),
    );
    expect(grants[0]).toEqual([{ repositoryName: 'team/granted', namespace: null }]);
    expect(grants[1]).toEqual(grants[0]);
    expect(counts.grants).toBe(1);
    expect(counts.sessions).toBe(1);
  });

  it('holds no grants for ownerless credentials or requests without a bearer, and does not query for them', async () => {
    const ownerless = await seedDockerCredential('request-auth-ownerless', {
      kind: 'temporary',
      ownerRole: null,
      scopes: [{ action: 'pull', target: 'team/ownerless' }],
    });
    const headers = await dockerBearerHeader(ownerless, ['repository:team/ownerless:pull']);
    const { env, counts } = countingEnv();
    const ownerlessGrants = await withAuth(env, headers, (auth) => auth.memberGrants);
    const anonymousGrants = await withAuth(env, {}, (auth) => auth.memberGrants);

    expect(ownerlessGrants).toEqual([]);
    expect(anonymousGrants).toEqual([]);
    expect(counts.grants).toBe(0);
  });

  it('keeps separate requests apart', async () => {
    const credential = await seedDockerCredential('request-auth-separate', {
      scopes: [{ action: 'pull', target: 'team/separate' }],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/separate:pull']);
    const { env, counts } = countingEnv();
    await withAuth(env, headers, (auth) => auth.bearer);
    await withAuth(env, headers, (auth) => auth.bearer);

    expect(counts.sessions).toBe(2);
  });

  it('is shared by the auth gate and the handler of one HTTP request', async () => {
    const credential = await seedDockerCredential('request-auth-http', {
      scopes: [
        { action: 'pull', target: 'team/shared-auth' },
        { action: 'push', target: 'team/shared-auth' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/shared-auth:pull,push']);
    const { env, counts } = countingEnv();
    // The gate authenticates the bearer, and the start-upload handler reads it again.
    const response = await createApp().fetch(
      new Request('http://localhost/v2/team/shared-auth/blobs/uploads/', {
        method: 'POST',
        headers,
      }),
      { ...env, DOCKER_REQUIRE_AUTH: 'true' },
    );
    expect(response.status).toBe(202);
    expect(counts.sessions).toBe(1);
  });
});

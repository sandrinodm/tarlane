import { applyD1Migrations } from 'cloudflare:test';
import { Effect } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';

import type { Env } from '../env.ts';
import type { RegistryServices } from '../runtime/layer.ts';

import { testEnv } from '../test/env.ts';
import {
  headers,
  publishDocument,
  put,
  seedPublishGrant,
  seedScopes,
  seedToken,
} from '../test/npm-fixtures.ts';
import { fetchWithRegistryAuthRequired } from '../test/registry-auth.ts';
import { runRegistry } from '../test/run.ts';
import { authenticateToken, makeRequestAuth, ownerGrantAllows, RequestAuth } from './tokens.ts';

type CountingEnv = {
  env: Env;
  counts: { lookups: number; grants: number };
};

/**
 * Wraps `env.DB` so token lookups and owner grant lookups are counted, and the first `failures`
 * token lookups reject.
 */
function countingEnv(failures = 0): CountingEnv {
  const counts = { lookups: 0, grants: 0 };
  let remainingFailures = failures;
  const target = testEnv.DB;
  const db = new Proxy(target, {
    get(dbTarget, property) {
      if (property === 'prepare') {
        return (query: string) => {
          if (
            query.includes('token_hash') &&
            query.trimStart().toLowerCase().startsWith('select')
          ) {
            counts.lookups += 1;
            if (remainingFailures > 0) {
              remainingFailures -= 1;
              throw new Error('d1 is down');
            }
          }

          if (query.includes('npm_publish_grants')) {
            counts.grants += 1;
          }

          return dbTarget.prepare(query);
        };
      }

      if (property === 'batch') {
        return dbTarget.batch.bind(dbTarget);
      }

      if (property === 'exec') {
        return dbTarget.exec.bind(dbTarget);
      }

      if (property === 'withSession') {
        return dbTarget.withSession.bind(dbTarget);
      }

      return undefined;
    },
  });
  return { env: { ...testEnv, DB: db }, counts };
}

/**
 * Runs `use` with the `RequestAuth` of a request carrying the given secret.
 */
function withAuth<A, E>(
  runEnv: Env,
  secret: string | null,
  use: (auth: RequestAuth['Service']) => Effect.Effect<A, E, RegistryServices>,
) {
  const requestHeaders = secret === null ? {} : headers(secret);
  return runRegistry(
    runEnv,
    Effect.gen(function* () {
      const auth = yield* makeRequestAuth(
        new Request('http://localhost/pkg', { headers: requestHeaders }),
      );
      return yield* use(auth);
    }),
  );
}

/**
 * Publishes a package as an administrator and returns its name, so grants can point at it.
 */
async function publishAsAdmin(): Promise<string> {
  const admin = await seedToken('request-auth-publisher');
  const packageName = `request-auth-${crypto.randomUUID()}`;
  await put(admin, packageName, publishDocument(packageName, '1.0.0'));
  return packageName;
}

describe('RequestAuth', () => {
  beforeAll(async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  it('authenticates the token once per request, however often it is asked', async () => {
    const secret = await seedToken('request-auth-once');
    const { env: counted, counts } = countingEnv();
    const results = await withAuth(counted, secret, (auth) =>
      Effect.all([auth.token, auth.token, auth.token], { concurrency: 1 }),
    );
    expect(results.map((token) => token?.name)).toEqual([
      'request-auth-once',
      'request-auth-once',
      'request-auth-once',
    ]);
    expect(counts.lookups).toBe(1);
  });

  it('remembers that the caller is not authenticated', async () => {
    const { env: counted, counts } = countingEnv();
    const results = await withAuth(counted, 'fnt_unknown_secret', (auth) =>
      Effect.all([auth.token, auth.token], { concurrency: 1 }),
    );
    expect(results).toEqual([null, null]);
    expect(counts.lookups).toBe(1);
  });

  it('does not remember a failed lookup', async () => {
    const secret = await seedToken('request-auth-retry');
    const { env: counted, counts } = countingEnv(1);
    const outcome = await withAuth(counted, secret, (auth) =>
      Effect.gen(function* () {
        const first = yield* Effect.flip(auth.token);
        const second = yield* auth.token;
        return { first, second };
      }),
    );
    expect(outcome.first).toMatchObject({ _tag: 'DatabaseError' });
    expect(outcome.second?.name).toBe('request-auth-retry');
    expect(counts.lookups).toBe(2);
  });

  it('keeps requests apart', async () => {
    const secret = await seedToken('request-auth-apart');
    const { env: counted, counts } = countingEnv();
    await withAuth(counted, secret, (auth) => auth.token);
    await withAuth(counted, secret, (auth) => auth.token);

    expect(counts.lookups).toBe(2);
  });

  it('loads the owner grants of a token once per request', async () => {
    const secret = await seedToken('request-auth-grants', {
      kind: 'automation',
      ownerRole: 'member',
    });
    await seedScopes(secret, [['publish', '*']]);
    const packageName = await publishAsAdmin();
    await seedPublishGrant(secret, { packageName });
    const token = await runRegistry(testEnv, authenticateToken(secret));
    expect(token).not.toBeNull();
    const { env: counted, counts } = countingEnv();
    const answers = await withAuth(counted, secret, (auth) =>
      Effect.all(
        [
          ownerGrantAllows(token!, packageName, null),
          ownerGrantAllows(token!, 'other-pkg', null),
          ownerGrantAllows(token!, packageName, null),
        ],
        { concurrency: 1 },
      ).pipe(Effect.provideService(RequestAuth, auth)),
    );
    expect(answers).toEqual([true, false, true]);
    expect(counts.grants).toBe(1);
  });

  it('queries the owner grants every time outside a request', async () => {
    const secret = await seedToken('request-auth-no-request', {
      kind: 'automation',
      ownerRole: 'member',
    });
    const packageName = await publishAsAdmin();
    await seedPublishGrant(secret, { packageName });
    const token = await runRegistry(testEnv, authenticateToken(secret));
    const { env: counted, counts } = countingEnv();
    const answers = await runRegistry(
      counted,
      Effect.all(
        [ownerGrantAllows(token!, packageName, null), ownerGrantAllows(token!, packageName, null)],
        {
          concurrency: 1,
        },
      ),
    );
    expect(answers).toEqual([true, true]);
    expect(counts.grants).toBe(2);
  });

  it('shares one token lookup between the auth gate and the handler of an HTTP request', async () => {
    const secret = await seedToken('request-auth-http');
    const { env: counted, counts } = countingEnv();
    const response = await fetchWithRegistryAuthRequired(counted, '/-/whoami', {
      headers: headers(secret),
    });
    expect(response.status).toBe(200);
    expect(counts.lookups).toBe(1);
  });

  it('clears cached token and owner grants on refresh to observe revocation and grant removal', async () => {
    const secret = await seedToken('request-auth-refresh', {
      kind: 'automation',
      ownerRole: 'member',
    });
    await seedScopes(secret, [['publish', '*']]);
    const packageName = await publishAsAdmin();
    await seedPublishGrant(secret, { packageName });
    const { env: counted, counts } = countingEnv();
    const outcome = await withAuth(counted, secret, (auth) =>
      Effect.gen(function* () {
        const before = yield* auth.token;
        const allowedBefore = yield* ownerGrantAllows(before!, packageName, null);

        yield* Effect.promise(() =>
          testEnv.DB.prepare(
            'DELETE FROM npm_publish_grants WHERE user_id = (SELECT owner_user_id FROM npm_tokens WHERE name = ?)',
          )
            .bind('request-auth-refresh')
            .run(),
        );
        const afterGrantRemoval = yield* auth.refresh;
        const allowedAfter = yield* ownerGrantAllows(afterGrantRemoval!, packageName, null);

        yield* Effect.promise(() =>
          testEnv.DB.prepare('UPDATE npm_tokens SET revoked_at = unixepoch() WHERE name = ?')
            .bind('request-auth-refresh')
            .run(),
        );
        const afterRevoke = yield* auth.refresh;
        return { allowedBefore, allowedAfter, afterRevoke };
      }).pipe(Effect.provideService(RequestAuth, auth)),
    );
    expect(outcome.allowedBefore).toBe(true);
    expect(outcome.allowedAfter).toBe(false);
    expect(outcome.afterRevoke).toBeNull();
    expect(counts.lookups).toBe(3);
    expect(counts.grants).toBe(2);
  });

  it('rejects a streaming publish when the token is revoked before the upload finishes', async () => {
    const tokenName = `request-auth-stream-revoke-${crypto.randomUUID()}`;
    const secret = await seedToken(tokenName);
    const packageName = `request-auth-stream-${crypto.randomUUID()}`;
    const payloadBytes = new TextEncoder().encode(
      JSON.stringify(publishDocument(packageName, '1.0.0')),
    );
    const split = Math.floor(payloadBytes.byteLength / 2);
    let step = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (step === 0) {
          step = 1;
          controller.enqueue(payloadBytes.subarray(0, split));
          return;
        }

        if (step === 1) {
          step = 2;
          await testEnv.DB.prepare('UPDATE npm_tokens SET revoked_at = unixepoch() WHERE name = ?')
            .bind(tokenName)
            .run();
          controller.enqueue(payloadBytes.subarray(split));
          controller.close();
        }
      },
    });
    const response = await fetchWithRegistryAuthRequired(
      testEnv,
      `/${encodeURIComponent(packageName)}`,
      {
        method: 'PUT',
        headers: headers(secret),
        body: stream,
      },
    );
    expect(response.status).toBe(401);
    const stored = await testEnv.DB.prepare('SELECT name FROM npm_packages WHERE name = ?')
      .bind(packageName)
      .first();
    expect(stored).toBeNull();
  });
});

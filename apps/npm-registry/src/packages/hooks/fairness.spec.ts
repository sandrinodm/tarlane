import { applyD1Migrations } from 'cloudflare:test';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';

import { testEnv } from '../../test/env.ts';
import { publishDocument, put, seedToken } from '../../test/npm-fixtures.ts';
import { runRegistry } from '../../test/run.ts';
import { dispatchHookDeliveries } from './index.ts';

/**
 * Hooks one user may own, all waiting at once in this test.
 */
const HOOKS_PER_OWNER = 100;

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Builds the statement that adds a hook, owned by a token's user, which waits for the last change
 * of its package. `lag` puts it further behind.
 */
function waitingHook(hook: {
  id: string;
  packageName: string;
  host: string;
  tokenName: string;
  lag: number;
}) {
  return testEnv.DB.prepare(
    `INSERT INTO npm_hooks (id, type, name, endpoint, secret, owner_user_id, delivered_seq, created_by_token_id)
     SELECT ?, 'package', ?, ?, 's', owner_user_id,
       (SELECT max(seq) FROM npm_package_changes WHERE package_name = ?) - ?, id
     FROM npm_tokens WHERE name = ?`,
  ).bind(
    hook.id,
    hook.packageName,
    `https://${hook.host}/${hook.id}`,
    hook.packageName,
    hook.lag,
    hook.tokenName,
  );
}

it('gives every owner a turn while other owners have many hooks with hanging endpoints', async () => {
  const admin = await seedToken('fairness-admin');
  const slowPackage = `fairness-slow-${crypto.randomUUID()}`;
  const goodPackage = `fairness-good-${crypto.randomUUID()}`;
  await put(admin, slowPackage, publishDocument(slowPackage, '1.0.0'));
  await put(admin, goodPackage, publishDocument(goodPackage, '1.0.0'));
  const slowOwners = ['fairness-a', 'fairness-b', 'fairness-c'];
  await Promise.all([...slowOwners, 'fairness-good'].map((name) => seedToken(name)));
  await testEnv.DB.batch([
    ...slowOwners.flatMap((tokenName) =>
      Array.from({ length: HOOKS_PER_OWNER }, (_, index) =>
        waitingHook({
          id: `${tokenName}-${String(index).padStart(3, '0')}`,
          packageName: slowPackage,
          host: 'slow.tarlane-test.com',
          tokenName,
          lag: 1,
        }),
      ),
    ),
    waitingHook({
      id: 'z-good',
      packageName: goodPackage,
      host: 'good.tarlane-test.com',
      tokenName: 'fairness-good',
      lag: 1,
    }),
  ]);
  const delivered = new Array<string>();
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>((input, init) => {
      const { hostname } = new URL(new Request(input, init).url);
      if (hostname === 'good.tarlane-test.com') {
        delivered.push(hostname);
        return Promise.resolve(new Response(null, { status: 204 }));
      }

      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }),
  );
  await runRegistry(testEnv, dispatchHookDeliveries());
  expect(delivered).toEqual(['good.tarlane-test.com']);
}, 60_000);

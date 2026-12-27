import { applyD1Migrations, createScheduledController } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Env } from './env.ts';

import worker from './index.ts';
import { MAX_PENDING_DELIVERIES_PER_HOOK } from './packages/hooks/claims.ts';
import { testEnv } from './test/env.ts';
import { fetchApi } from './test/fetch-api.ts';
import { publishDocument, put, seedToken } from './test/npm-fixtures.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * Records every console line written after the call.
 */
function captureLogs(): () => string {
  const sinks = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => undefined),
  );
  return () =>
    sinks.flatMap((sink) => sink.mock.calls.map((call) => JSON.stringify(call))).join('\n');
}

/**
 * Runs the cron entrypoint.
 */
function runScheduled(env: Env): Promise<void> {
  return worker.scheduled(createScheduledController(), env);
}

/**
 * Adds a hook for one package that is waiting for the package's last change.
 */
async function seedWaitingHook(packageName: string, id: string): Promise<void> {
  await testEnv.DB.prepare(
    `INSERT INTO npm_hooks (id, type, name, endpoint, secret, owner_user_id, delivered_seq, created_by_token_id)
     SELECT ?, 'package', ?, ?, 's', owner_user_id,
       (SELECT max(seq) - 1 FROM npm_package_changes WHERE package_name = ?), id
     FROM npm_tokens WHERE name = ?`,
  )
    .bind(id, packageName, `https://hooks.tarlane-test.com/${id}`, packageName, packageName)
    .run();
}

describe('scheduled', () => {
  it('delivers waiting hooks', async () => {
    const packageName = `scheduled-${crypto.randomUUID()}`;
    const token = await seedToken(packageName);
    await put(token, packageName, publishDocument(packageName, '1.0.0'));
    await seedWaitingHook(packageName, `hook-${packageName}`);
    const delivered = new Array<string>();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        delivered.push(new Request(input, init).url);
        return new Response(null, { status: 204 });
      }),
    );
    await runScheduled(testEnv);
    expect(delivered).toEqual([`https://hooks.tarlane-test.com/hook-${packageName}`]);
  });

  it('still delivers hooks when the cleanup fails', async () => {
    const packageName = `scheduled-failing-${crypto.randomUUID()}`;
    const token = await seedToken(packageName);
    await put(token, packageName, publishDocument(packageName, '1.0.0'));
    await seedWaitingHook(packageName, `hook-${packageName}`);
    const delivered = new Array<string>();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        delivered.push(new Request(input, init).url);
        return new Response(null, { status: 204 });
      }),
    );
    const logs = captureLogs();
    await testEnv.DB.prepare('ALTER TABLE npm_oidc_replay_nonces RENAME TO nonces_away').run();
    try {
      await runScheduled(testEnv);
    } finally {
      await testEnv.DB.prepare('ALTER TABLE nonces_away RENAME TO npm_oidc_replay_nonces').run();
    }

    expect(logs()).toContain('maintenance.step.failed');
    expect(delivered).toHaveLength(1);
  });

  it('logs a Worker without its bindings instead of rejecting the event', async () => {
    const logs = captureLogs();
    const unbound: Env = { ...testEnv };
    Reflect.deleteProperty(unbound, 'BUCKET');
    await runScheduled(unbound);
    expect(logs()).toContain('npm.cron.failed');
  });
});

describe('fetch', () => {
  it.each(['DB', 'BUCKET'])('answers 500 and logs why when %s is not bound', async (binding) => {
    const logs = captureLogs();
    const unbound: Env = { ...testEnv };
    Reflect.deleteProperty(unbound, binding);
    const response = await fetchApi(unbound, new Request('http://localhost/-/ping'));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('binding');
    expect(logs()).toContain('The DB and BUCKET bindings are required.');
  });
});

describe('hooks with a failing endpoint', () => {
  it('does not queue more than the allowed retries for one hook', async () => {
    const packageName = `scheduled-full-${crypto.randomUUID()}`;
    const token = await seedToken(packageName);
    await put(token, packageName, publishDocument(packageName, '1.0.0'));
    const hookId = `hook-${packageName}`;
    await seedWaitingHook(packageName, hookId);
    const insert = testEnv.DB.prepare(
      `INSERT INTO npm_hook_deliveries (id, hook_id, change_seq, package_name, payload_key, signature, target_fingerprint, attempts, next_attempt_at, created_at)
       VALUES (?, ?, 1, ?, 'none', 's', 'f', 1, unixepoch() + 3600, unixepoch())`,
    );
    await testEnv.DB.batch(
      Array.from({ length: MAX_PENDING_DELIVERIES_PER_HOOK }, (_, index) =>
        insert.bind(`${hookId}-${index}`, hookId, packageName),
      ),
    );
    const attempts = vi.fn<typeof fetch>(async () => new Response(null, { status: 500 }));
    vi.stubGlobal('fetch', attempts);
    const logs = captureLogs();
    await runScheduled(testEnv);
    expect(attempts).toHaveBeenCalledTimes(1);
    expect(logs()).toContain('too_many_pending');
    const row = await testEnv.DB.prepare(
      'SELECT count(*) AS total FROM npm_hook_deliveries WHERE hook_id = ?',
    )
      .bind(hookId)
      .first<{ total: number }>();
    expect(row?.total).toBe(MAX_PENDING_DELIVERIES_PER_HOOK);
  });
});

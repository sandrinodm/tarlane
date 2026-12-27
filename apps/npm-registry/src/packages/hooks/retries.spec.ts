import { it } from '@effect/vitest';
import { Hashing, toHex } from '@tarlane/crypto';
import { Database, DatabaseError } from '@tarlane/db/d1';
import { ObjectStorage, StorageError } from '@tarlane/storage';
import { applyD1Migrations } from 'cloudflare:test';
import { Clock, Effect, Exit, Fiber, Schema } from 'effect';
import { afterEach, beforeAll, describe, expect, vi } from 'vitest';

import { testEnv } from '../../test/env.ts';
import { headers, publishDocument, put, seedToken } from '../../test/npm-fixtures.ts';
import { fetchWithRegistryAuthDisabled } from '../../test/registry-auth.ts';
import { registryTestLayer } from '../../test/run.ts';
import { HOOK_PAYLOAD_SWEEP_CURSOR_KEY, sweepHookDeliveries } from '../cleanup/index.ts';
import { dispatchHookDeliveries, HOOK_PAYLOAD_PREFIX, MAX_DELIVERY_AGE_SECONDS } from './index.ts';

/**
 * Decodes the `id` and `name` fields of a delivered webhook envelope JSON body.
 */
const decodeDeliveryEnvelope = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      /**
       * Unique delivery identifier.
       */
      id: Schema.String,

      /**
       * Package name carried in the envelope.
       */
      name: Schema.String,
    }),
  ),
);

/**
 * Encodes a test payload to JSON using Effect Schema.
 */
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});
afterEach(() => vi.unstubAllGlobals());

type Sent = { body: string; signature: string | null; id: string | null; url: string };

type Fixture = {
  /**
   * Hook id.
   */
  id: string;

  /**
   * Package the hook watches.
   */
  name: string;

  /**
   * Secret of the token that publishes the package.
   */
  admin: string;

  /**
   * Secret of the token that created the hook.
   */
  creator: string;

  /**
   * Deliveries of this fixture's package, in order.
   */
  sent: Array<Sent>;
};

/**
 * Creates a pending event without performing a real outbound request. Every delivery of the
 * fixture's package is recorded and answered with the next status; other deliveries get 204.
 */
async function fixture(
  statuses: Array<number | 'network'>,
  options: { restricted?: boolean; creatorScopes?: (name: string) => Array<[string, string]> } = {},
): Promise<Fixture> {
  const name = `retry-${crypto.randomUUID()}`;
  const admin = await seedToken(name);
  const creator =
    options.creatorScopes === undefined
      ? admin
      : await seedToken(`${name}-creator`, {
          kind: 'automation',
          scopes: options.creatorScopes(name),
        });
  const sent: Array<Sent> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const body = await request.text();
      if (!body.includes(name)) {
        return new Response(null, { status: 204 });
      }

      sent.push({
        body,
        signature: request.headers.get('x-npm-signature'),
        id: decodeDeliveryEnvelope(body).id,
        url: request.url,
      });
      const status = statuses[Math.min(sent.length - 1, statuses.length - 1)] ?? 204;
      if (status === 'network') {
        throw new TypeError('network unavailable');
      }

      return new Response(null, { status });
    }),
  );
  const document = options.restricted
    ? { ...publishDocument(name, '0.0.1'), access: 'restricted' }
    : publishDocument(name, '0.0.1');
  if (options.restricted) {
    // The package must exist before a narrowly scoped token can hook it.
    expect((await put(admin, name, document)).status).toBe(200);
  }

  const response = await fetchWithRegistryAuthDisabled(testEnv, '/-/npm/v1/hooks/hook', {
    method: 'POST',
    headers: headers(creator),
    body: JSON.stringify({
      type: 'package',
      name,
      endpoint: `https://hooks.tarlane-test.com/${name}?secret=hidden`,
      secret: 'retry-secret',
    }),
  });
  expect(response.status).toBe(200);
  const { id } = await response.json<{ id: string }>();
  expect((await put(admin, name, { ...document, ...publishDocument(name, '1.0.0') })).status).toBe(
    200,
  );
  return { id, name, admin, creator, sent };
}

/**
 * Makes the stored retry eligible without wall-clock sleeps.
 */
async function due(id: string): Promise<void> {
  await testEnv.DB.prepare('UPDATE npm_hook_deliveries SET next_attempt_at = 0 WHERE hook_id = ?')
    .bind(id)
    .run();
}

type Pending = {
  attempts: number;
  next_attempt_at: number;
  last_response_code: number | null;
  payload_key: string;
  created_at: number;
};

/**
 * Reads the pending retry of a hook through the real D1 binding, or null when there is none.
 */
async function pending(id: string): Promise<Pending | null> {
  return testEnv.DB.prepare(
    'SELECT attempts, next_attempt_at, last_response_code, payload_key, created_at FROM npm_hook_deliveries WHERE hook_id = ?',
  )
    .bind(id)
    .first<Pending>();
}

/**
 * Reads the pending retry of a hook and fails when there is none.
 */
async function outcome(id: string): Promise<Pending> {
  const row = await pending(id);
  expect(row).not.toBeNull();
  return row!;
}

/**
 * Whether a stored delivery body still exists in R2.
 */
async function payloadStored(key: string): Promise<boolean> {
  return (await testEnv.BUCKET.head(key)) !== null;
}

/**
 * Status the hook reports to `npm hook ls`.
 */
async function hookStatus(
  id: string,
): Promise<{ last_response_code: number | null; delivered_seq: number }> {
  const row = await testEnv.DB.prepare(
    'SELECT last_response_code, delivered_seq FROM npm_hooks WHERE id = ?',
  )
    .bind(id)
    .first<{ last_response_code: number | null; delivered_seq: number }>();
  return row!;
}

/**
 * Fingerprint the registry stores for an endpoint and secret.
 */
async function fingerprint(endpoint: string, secret: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify([endpoint, secret])),
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Sends a hook route request as the given token.
 */
function hookRequest(token: string, id: string, init: RequestInit): Promise<Response> {
  return fetchWithRegistryAuthDisabled(testEnv, `/-/npm/v1/hooks/hook/${id}`, {
    ...init,
    headers: headers(token),
  });
}

/**
 * Registers a package hook for the hanging-retry test.
 */
function addHook(token: string, name: string, endpoint: string) {
  return Effect.promise(async () => {
    const response = await fetchWithRegistryAuthDisabled(testEnv, '/-/npm/v1/hooks/hook', {
      method: 'POST',
      headers: headers(token),
      body: encodeJson({ type: 'package', name, endpoint, secret: 's' }),
    });
    expect(response.status).toBe(200);
  });
}

/**
 * Inserts a pending row with a stored body for an existing hook.
 */
async function seedPending(hookId: string, createdAt: number): Promise<string> {
  const deliveryId = `${hookId}:${crypto.randomUUID()}`;
  const key = `${HOOK_PAYLOAD_PREFIX}${encodeURIComponent(deliveryId)}/body`;
  await testEnv.BUCKET.put(key, '{}');
  await testEnv.DB.prepare(
    `INSERT INTO npm_hook_deliveries (id, hook_id, change_seq, package_name, payload_key, signature, target_fingerprint, attempts, next_attempt_at, created_at)
       VALUES (?, ?, 1, 'p', ?, 'sha256=00', 'f', 1, ?, ?)`,
  )
    .bind(deliveryId, hookId, key, 4_000_000_000, createdAt)
    .run();
  return key;
}

/**
 * Counts stored hook delivery bodies in R2.
 */
function countStoredPayloads() {
  return Effect.promise(() => testEnv.BUCKET.list({ prefix: HOOK_PAYLOAD_PREFIX })).pipe(
    Effect.map((listed) => listed.objects.length),
  );
}

/**
 * Runs dispatch until no change is delivered for the first time.
 */
const drain = Effect.fnUntraced(function* () {
  while ((yield* dispatchHookDeliveries()) > 0) {
    /* Drain. */
  }
});

describe('durable hook retries', () => {
  it.effect.each([503, 429, 'network'] as const)(
    'retries transient %s with identical payload, signature and delivery id',
    (failure) =>
      Effect.gen(function* () {
        const { id, sent } = yield* Effect.promise(() => fixture([failure, 204]));
        yield* dispatchHookDeliveries();
        const first = yield* Effect.promise(() => outcome(id));
        expect(first).toMatchObject({
          attempts: 1,
          last_response_code: failure === 'network' ? 0 : failure,
        });
        expect(first.next_attempt_at).toBeGreaterThan(0);
        yield* dispatchHookDeliveries();
        expect(sent).toHaveLength(1);
        yield* Effect.promise(() => due(id));
        yield* dispatchHookDeliveries();
        expect(sent).toHaveLength(2);
        expect(sent[1]).toEqual(sent[0]);
        expect(sent[0]?.id).toMatch(new RegExp(`^${id}:`));
        expect(sent[0]?.signature).toMatch(/^sha256=[a-f0-9]{64}$/);
        // A delivered retry leaves neither a row nor a stored body behind.
        expect(yield* Effect.promise(() => pending(id))).toBeNull();
        expect(yield* Effect.promise(() => payloadStored(first.payload_key))).toBe(false);
        expect((yield* Effect.promise(() => hookStatus(id))).last_response_code).toBe(204);
      }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );

  it.effect(
    'keeps a committed claim and payload after interruption and retries the exact event without data loss',
    () => {
      const futureSweepAt = Math.floor(Date.now() / 1000) + 4 * 86_400;
      return Effect.gen(function* () {
        yield* drain();
        const { id, sent } = yield* Effect.promise(() => fixture([204]));
        const database = yield* Database;
        let committed!: () => void;
        let release!: () => void;
        const commit = new Promise<void>((resolve) => {
          committed = resolve;
        });
        const response = new Promise<void>((resolve) => {
          release = resolve;
        });
        const delayed = Database.of({
          ...database,
          query: (operation, run) =>
            database.query(operation, (db) =>
              Effect.tap(run(db), () =>
                Effect.promise(async () => {
                  if (operation === 'hooks.claim' && (await pending(id)) !== null) {
                    committed();
                    await response;
                  }
                }),
              ),
            ),
        });
        const fiber = yield* Effect.forkChild(
          dispatchHookDeliveries().pipe(Effect.provideService(Database, delayed)),
        );
        yield* Effect.promise(() => commit);
        yield* Fiber.interrupt(fiber);
        release();
        const row = yield* Effect.promise(() => outcome(id));
        expect((yield* Effect.promise(() => hookStatus(id))).delivered_seq).toBeGreaterThan(0);
        expect(sent).toEqual([]);
        const stored = yield* Effect.promise(() => testEnv.BUCKET.get(row.payload_key));
        expect(stored).not.toBeNull();
        const body = yield* Effect.promise(() => stored!.text());
        // Even with a bounded expiry pass that leaves this row, the object sweep must preserve its body.
        yield* sweepHookDeliveries(futureSweepAt, {
          rowLimit: 0,
          maxPages: 100,
          pageSize: 1000,
        });
        expect(yield* Effect.promise(() => payloadStored(row.payload_key))).toBe(true);
        expect(yield* Effect.promise(() => pending(id))).not.toBeNull();
        yield* Effect.promise(() => due(id));
        yield* dispatchHookDeliveries();
        expect(sent).toHaveLength(1);
        expect(sent[0]?.body).toBe(body);
        expect(sent[0]?.id).toBe(decodeDeliveryEnvelope(body).id);
        expect(yield* Effect.promise(() => pending(id))).toBeNull();
        expect(yield* Effect.promise(() => payloadStored(row.payload_key))).toBe(false);
      }).pipe(Effect.provide(registryTestLayer(testEnv)));
    },
  );

  it.effect('deletes the stored payload when the claim is rejected without committing', () => {
    const later = Math.floor(Date.now() / 1000) + 4 * 86_400;
    return Effect.gen(function* () {
      yield* drain();
      const { id, sent } = yield* Effect.promise(() => fixture([204]));
      const database = yield* Database;
      const keys: Array<string> = [];
      const storage = yield* ObjectStorage;
      yield* dispatchHookDeliveries().pipe(
        Effect.provideService(Database, {
          ...database,
          query: (operation, run) =>
            operation === 'hooks.claim'
              ? Effect.fail(new DatabaseError({ operation, cause: new Error('batch rejected') }))
              : database.query(operation, run),
        }),
        Effect.provideService(ObjectStorage, {
          ...storage,
          put: (key, value, options) => {
            if (key.startsWith(HOOK_PAYLOAD_PREFIX)) {
              keys.push(key);
            }

            return storage.put(key, value, options);
          },
        }),
      );
      expect(keys.length).toBeGreaterThan(0);
      expect(yield* Effect.promise(() => pending(id))).toBeNull();
      expect(sent).toEqual([]);
      // A rejected claim does not prove that nothing committed, so the body stays until the sweep finds no row
      // referencing it past the maximum retry age.
      for (const key of keys) {
        expect(yield* Effect.promise(() => payloadStored(key))).toBe(true);
      }

      for (let run = 0; run < 2; run += 1) {
        yield* sweepHookDeliveries(later, { rowLimit: 0, maxPages: 100, pageSize: 1000 });
      }

      for (const key of keys) {
        expect(yield* Effect.promise(() => payloadStored(key))).toBe(false);
      }

      // The position never moved, so the next run delivers the change.
      yield* drain();
      expect(sent).toHaveLength(1);
    }).pipe(Effect.provide(registryTestLayer(testEnv)));
  });

  it.effect.each([
    {
      failure: 'a database error',
      fail: () =>
        Effect.fail(
          new DatabaseError({
            operation: 'hooks.claim',
            cause: new Error('Network connection lost'),
          }),
        ),
    },
    { failure: 'a defect', fail: () => Effect.die(new Error('defect after commit')) },
  ])(
    'keeps a committed claim and payload when $failure hides it and retries the exact event once',
    ({ fail }) => {
      const futureSweepAt = Math.floor(Date.now() / 1000) + 4 * 86_400;
      return Effect.gen(function* () {
        yield* drain();
        const { id, sent } = yield* Effect.promise(() => fixture([204]));
        const database = yield* Database;
        const unobserved = Database.of({
          ...database,
          // The real claim commits, then its result is lost.
          query: (operation, run) =>
            database
              .query(operation, run)
              .pipe(
                Effect.tap(() =>
                  operation === 'hooks.claim'
                    ? Effect.promise(() => pending(id)).pipe(
                        Effect.flatMap((row) => (row === null ? Effect.void : fail())),
                      )
                    : Effect.void,
                ),
              ),
        });
        yield* Effect.exit(
          dispatchHookDeliveries().pipe(Effect.provideService(Database, unobserved)),
        );
        const row = yield* Effect.promise(() => outcome(id));
        expect((yield* Effect.promise(() => hookStatus(id))).delivered_seq).toBeGreaterThan(0);
        expect(sent).toEqual([]);
        const stored = yield* Effect.promise(() => testEnv.BUCKET.get(row.payload_key));
        expect(stored).not.toBeNull();
        const body = yield* Effect.promise(() => stored!.text());
        yield* sweepHookDeliveries(futureSweepAt, {
          rowLimit: 0,
          maxPages: 100,
          pageSize: 1000,
        });
        expect(yield* Effect.promise(() => payloadStored(row.payload_key))).toBe(true);
        yield* Effect.promise(() => due(id));
        yield* dispatchHookDeliveries();
        expect(sent).toHaveLength(1);
        expect(sent[0]?.body).toBe(body);
        expect(yield* Effect.promise(() => pending(id))).toBeNull();
        expect(yield* Effect.promise(() => payloadStored(row.payload_key))).toBe(false);
      }).pipe(Effect.provide(registryTestLayer(testEnv)));
    },
  );

  it.effect('stores the signed body in R2 and neither the body nor the endpoint in D1', () =>
    Effect.gen(function* () {
      const { id, sent } = yield* Effect.promise(() => fixture([503]));
      yield* dispatchHookDeliveries();
      const row = yield* Effect.promise(() =>
        testEnv.DB.prepare('SELECT * FROM npm_hook_deliveries WHERE hook_id = ?').bind(id).first(),
      );
      expect(row).not.toBeNull();
      expect(Object.keys(row!).toSorted()).toEqual(
        [
          'attempts',
          'change_seq',
          'created_at',
          'hook_id',
          'id',
          'last_response_code',
          'next_attempt_at',
          'package_name',
          'payload_key',
          'signature',
          'target_fingerprint',
        ].toSorted(),
      );
      expect(encodeJson(row)).not.toContain('hidden');
      expect(row!.payload_key).toMatch(new RegExp(`^${HOOK_PAYLOAD_PREFIX}`));
      expect(row!.target_fingerprint).toBe(
        yield* Effect.promise(() =>
          fingerprint(
            `https://hooks.tarlane-test.com/${String(row!.package_name)}?secret=hidden`,
            'retry-secret',
          ),
        ),
      );
      const stored = yield* Effect.promise(() => testEnv.BUCKET.get(String(row!.payload_key)));
      expect(yield* Effect.promise(() => stored!.text())).toBe(sent[0]?.body);
    }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );

  it.effect.each([302, 400, 401, 404])('does not retry terminal HTTP %s', (status) =>
    Effect.gen(function* () {
      const { id, sent } = yield* Effect.promise(() => fixture([status]));
      yield* dispatchHookDeliveries();
      expect(yield* Effect.promise(() => pending(id))).toBeNull();
      yield* Effect.promise(() => due(id));
      yield* dispatchHookDeliveries();
      expect(sent).toHaveLength(1);
      expect((yield* Effect.promise(() => hookStatus(id))).last_response_code).toBe(status);
      const keys = yield* Effect.promise(() =>
        testEnv.BUCKET.list({ prefix: `${HOOK_PAYLOAD_PREFIX}${encodeURIComponent(`${id}:`)}` }),
      );
      expect(keys.objects).toEqual([]);
    }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );

  it.effect('gives up after three further attempts with increasing backoff', () =>
    Effect.gen(function* () {
      const { id, sent } = yield* Effect.promise(() => fixture([503]));
      yield* dispatchHookDeliveries();
      const nextTimes: Array<number> = [];
      let payloadKey = '';
      for (let attempt = 1; attempt <= 3; attempt++) {
        const row = yield* Effect.promise(() => outcome(id));
        expect(row.attempts).toBe(attempt);
        nextTimes.push(row.next_attempt_at);
        payloadKey = row.payload_key;
        yield* Effect.promise(() => due(id));
        yield* dispatchHookDeliveries();
      }

      expect(nextTimes[1]! - nextTimes[0]!).toBeGreaterThanOrEqual(240);
      expect(nextTimes[2]! - nextTimes[1]!).toBeGreaterThanOrEqual(1500);
      expect(yield* Effect.promise(() => pending(id))).toBeNull();
      expect(yield* Effect.promise(() => payloadStored(payloadKey))).toBe(false);
      expect((yield* Effect.promise(() => hookStatus(id))).last_response_code).toBe(503);
      yield* Effect.promise(() => due(id));
      yield* dispatchHookDeliveries();
      expect(sent).toHaveLength(4);
      expect(sent.every((delivery) => JSON.stringify(delivery) === JSON.stringify(sent[0]))).toBe(
        true,
      );
    }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );

  it.effect('cancels a retry when the creating token is revoked', () =>
    Effect.gen(function* () {
      const { id, sent } = yield* Effect.promise(() => fixture([503, 204]));
      yield* dispatchHookDeliveries();
      yield* Effect.promise(() =>
        testEnv.DB.prepare(
          'UPDATE npm_tokens SET revoked_at = 1 WHERE id = (SELECT created_by_token_id FROM npm_hooks WHERE id = ?)',
        )
          .bind(id)
          .run(),
      );
      yield* Effect.promise(() => due(id));
      yield* dispatchHookDeliveries();
      expect(sent).toHaveLength(1);
      expect(yield* Effect.promise(() => pending(id))).toBeNull();
    }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );

  it.effect('applies the SSRF guard again on retries and stops retrying unsafe URLs', () =>
    Effect.gen(function* () {
      const { id, sent } = yield* Effect.promise(() => fixture([503, 204]));
      yield* dispatchHookDeliveries();
      const unsafe = 'https://127.0.0.1/private';
      const unsafeFingerprint = yield* Effect.promise(() => fingerprint(unsafe, 'retry-secret'));
      // Both the hook and the stored fingerprint point at the unsafe URL, so only the send-time guard can refuse it.
      yield* Effect.promise(() =>
        testEnv.DB.batch([
          testEnv.DB.prepare('UPDATE npm_hooks SET endpoint = ? WHERE id = ?').bind(unsafe, id),
          testEnv.DB.prepare(
            'UPDATE npm_hook_deliveries SET target_fingerprint = ?, next_attempt_at = 0 WHERE hook_id = ?',
          ).bind(unsafeFingerprint, id),
        ]),
      );
      yield* dispatchHookDeliveries();
      expect(sent).toHaveLength(1);
      expect(yield* Effect.promise(() => pending(id))).toBeNull();
      expect((yield* Effect.promise(() => hookStatus(id))).last_response_code).toBe(0);
    }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );

  it.effect('claims a due retry only once across concurrent dispatchers', () =>
    Effect.gen(function* () {
      const { id, sent } = yield* Effect.promise(() => fixture([503, 204]));
      yield* dispatchHookDeliveries();
      yield* Effect.promise(() => due(id));
      yield* Effect.all(
        [dispatchHookDeliveries(), dispatchHookDeliveries(), dispatchHookDeliveries()],
        {
          concurrency: 3,
        },
      );
      expect(sent).toHaveLength(2);
      expect(yield* Effect.promise(() => pending(id))).toBeNull();
      expect((yield* Effect.promise(() => hookStatus(id))).last_response_code).toBe(204);
    }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );

  it.effect('works through more due retries than one batch holds in a single run', () =>
    Effect.gen(function* () {
      const { id, admin, name, sent } = yield* Effect.promise(() =>
        fixture([503, 503, 503, 503, 503, 503, 503, 204]),
      );
      for (let index = 1; index <= 6; index += 1) {
        yield* Effect.promise(() => put(admin, name, publishDocument(name, `1.0.${index}`)));
      }

      yield* drain();
      expect(sent).toHaveLength(7);
      const queued = yield* Effect.promise(() =>
        testEnv.DB.prepare('SELECT count(*) AS total FROM npm_hook_deliveries WHERE hook_id = ?')
          .bind(id)
          .first<{ total: number }>(),
      );
      expect(queued?.total).toBe(7);
      yield* Effect.promise(() => due(id));
      yield* dispatchHookDeliveries();
      expect(sent).toHaveLength(14);
      expect(yield* Effect.promise(() => pending(id))).toBeNull();
    }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );

  it.effect('gives up a retry past the maximum age without sending it', () =>
    Effect.gen(function* () {
      const { id, sent } = yield* Effect.promise(() => fixture([503, 204]));
      yield* dispatchHookDeliveries();
      const row = yield* Effect.promise(() => outcome(id));
      yield* Effect.promise(() =>
        testEnv.DB.prepare(
          'UPDATE npm_hook_deliveries SET created_at = ?, next_attempt_at = 0 WHERE hook_id = ?',
        )
          .bind(row.created_at - MAX_DELIVERY_AGE_SECONDS - 1, id)
          .run(),
      );
      yield* dispatchHookDeliveries();
      expect(sent).toHaveLength(1);
      expect(yield* Effect.promise(() => pending(id))).toBeNull();
      expect(yield* Effect.promise(() => payloadStored(row.payload_key))).toBe(false);
    }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );

  it.effect('keeps the status of a newer delivery when a late retry of an older change fails', () =>
    Effect.gen(function* () {
      const { id, admin, name, sent } = yield* Effect.promise(() => fixture([503, 204, 503]));
      yield* dispatchHookDeliveries();
      yield* Effect.promise(() => put(admin, name, publishDocument(name, '1.0.1')));
      yield* dispatchHookDeliveries();
      expect(sent).toHaveLength(2);
      expect((yield* Effect.promise(() => hookStatus(id))).last_response_code).toBe(204);
      yield* Effect.promise(() => due(id));
      yield* dispatchHookDeliveries();
      expect(sent).toHaveLength(3);
      expect(sent[2]?.body).toBe(sent[0]?.body);
      expect((yield* Effect.promise(() => hookStatus(id))).last_response_code).toBe(204);
    }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );
});

describe('hook retry cancellation', () => {
  it.effect.each([false, true])(
    'refreshes a rotated first-delivery claim when R2 failure is %s',
    (failStore) =>
      Effect.gen(function* () {
        yield* drain();
        const { id, creator, sent } = yield* Effect.promise(() => fixture([503]));
        const endpoint = 'https://elsewhere.tarlane-test.com/rotated';
        const secret = 'new-signing-secret';
        const storage = yield* ObjectStorage;
        let rotated = false;
        const count = yield* dispatchHookDeliveries().pipe(
          Effect.provideService(ObjectStorage, {
            ...storage,
            put: (key, value, options) => {
              const normal = storage.put(key, value, options);
              if (!key.startsWith(`${HOOK_PAYLOAD_PREFIX}${encodeURIComponent(`${id}:`)}`)) {
                return normal;
              }

              const write = failStore
                ? Effect.fail(
                    new StorageError({ operation: 'put', key, cause: new Error('R2 unavailable') }),
                  )
                : normal;
              if (rotated) {
                return write;
              }

              rotated = true;
              return Effect.promise(async () => {
                const response = await hookRequest(creator, id, {
                  method: 'PUT',
                  body: encodeJson({ endpoint, secret }),
                });
                expect(response.status).toBe(200);
              }).pipe(Effect.andThen(write));
            },
          }),
        );
        expect(count).toBe(1);
        expect(sent).toHaveLength(1);
        expect(sent[0]?.url).toBe(endpoint);
        const queued = yield* Effect.promise(() =>
          testEnv.DB.prepare(
            'SELECT target_fingerprint AS fingerprint FROM npm_hook_deliveries WHERE hook_id = ?',
          )
            .bind(id)
            .first<{ fingerprint: string }>(),
        );
        const expected = yield* Effect.promise(() => fingerprint(endpoint, secret));
        expect(queued?.fingerprint ?? null).toBe(failStore ? null : expected);
        const body = sent[0]?.body ?? '';
        const hashing = yield* Hashing;
        expect(sent[0]?.signature).toBe(`sha256=${toHex(yield* hashing.hmacSha256(secret, body))}`);
      }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );

  it.effect('authorizes the first delivery using the visibility of its packument', () =>
    Effect.gen(function* () {
      yield* drain();
      const { id, name, sent } = yield* Effect.promise(() =>
        fixture([204], { restricted: true, creatorScopes: (target) => [['read', target]] }),
      );
      yield* Effect.promise(async () => {
        await testEnv.DB.prepare("UPDATE npm_packages SET visibility = 'public' WHERE name = ?")
          .bind(name)
          .run();
        await testEnv.DB.prepare(
          'UPDATE npm_token_scopes SET target = ? WHERE token_id = (SELECT created_by_token_id FROM npm_hooks WHERE id = ?)',
        )
          .bind('unrelated-package', id)
          .run();
      });
      const database = yield* Database;
      let tightened = false;
      const count = yield* dispatchHookDeliveries().pipe(
        Effect.provideService(Database, {
          ...database,
          query: (operation, run) => {
            if (operation !== 'packages.packument' || tightened) {
              return database.query(operation, run);
            }

            tightened = true;
            return Effect.promise(() =>
              testEnv.DB.prepare("UPDATE npm_packages SET visibility = 'private' WHERE name = ?")
                .bind(name)
                .run(),
            ).pipe(Effect.andThen(database.query(operation, run)));
          },
        }),
      );
      expect(tightened).toBe(true);
      expect(count).toBe(0);
      expect(sent).toEqual([]);
    }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );

  it.effect('drains unreadable changes across rounds without counting deliveries', () =>
    Effect.gen(function* () {
      yield* drain();
      const { id, name, sent } = yield* Effect.promise(() => fixture([204]));
      yield* Effect.promise(async () => {
        await testEnv.DB.batch([
          testEnv.DB.prepare(
            'UPDATE npm_tokens SET revoked_at = 1 WHERE id = (SELECT created_by_token_id FROM npm_hooks WHERE id = ?)',
          ).bind(id),
          ...Array.from({ length: 8 }, (_unused, index) =>
            testEnv.DB.prepare('UPDATE npm_packages SET metadata_rev = ? WHERE name = ?').bind(
              `skipped-${index}`,
              name,
            ),
          ),
        ]);
      });
      expect(yield* dispatchHookDeliveries()).toBe(0);
      expect(sent).toEqual([]);
      const head = yield* Effect.promise(() =>
        testEnv.DB.prepare('SELECT max(seq) AS seq FROM npm_package_changes').first<{
          seq: number;
        }>(),
      );
      expect((yield* Effect.promise(() => hookStatus(id))).delivered_seq).toBe(head?.seq);
    }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );

  it.effect.each([
    { field: 'endpoint', update: { endpoint: 'https://elsewhere.tarlane-test.com/new' } },
    { field: 'secret', update: { secret: 'rotated-secret' } },
  ] as const)('cancels queued retries when the $field changes through PUT', ({ update }) =>
    Effect.gen(function* () {
      const { id, creator, sent } = yield* Effect.promise(() => fixture([503, 204]));
      yield* dispatchHookDeliveries();
      const row = yield* Effect.promise(() => outcome(id));
      const response = yield* Effect.promise(() =>
        hookRequest(creator, id, { method: 'PUT', body: encodeJson(update) }),
      );
      expect(response.status).toBe(200);
      expect(yield* Effect.promise(() => pending(id))).toBeNull();
      expect(yield* Effect.promise(() => payloadStored(row.payload_key))).toBe(false);
      yield* dispatchHookDeliveries();
      expect(sent).toHaveLength(1);
    }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );

  it.effect(
    'cancels a queued retry when the endpoint no longer matches the one the body was signed for',
    () =>
      Effect.gen(function* () {
        const { id, sent } = yield* Effect.promise(() => fixture([503, 204]));
        yield* dispatchHookDeliveries();
        yield* Effect.promise(() =>
          testEnv.DB.prepare(
            "UPDATE npm_hooks SET endpoint = 'https://elsewhere.tarlane-test.com/direct' WHERE id = ?",
          )
            .bind(id)
            .run(),
        );
        yield* Effect.promise(() => due(id));
        yield* dispatchHookDeliveries();
        expect(sent).toHaveLength(1);
        expect(yield* Effect.promise(() => pending(id))).toBeNull();
      }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );

  it.effect(
    'does not send a retry when the endpoint changes between its checks and its claim',
    () =>
      Effect.gen(function* () {
        const { id, sent } = yield* Effect.promise(() => fixture([503, 204]));
        yield* dispatchHookDeliveries();
        yield* Effect.promise(() => due(id));
        const database = yield* Database;
        yield* dispatchHookDeliveries().pipe(
          Effect.provideService(Database, {
            ...database,
            query: (operation, run) =>
              operation === 'hooks.claimAttempt'
                ? Effect.promise(() =>
                    testEnv.DB.prepare(
                      "UPDATE npm_hooks SET endpoint = 'https://elsewhere.tarlane-test.com/raced' WHERE id = ?",
                    )
                      .bind(id)
                      .run(),
                  ).pipe(Effect.andThen(database.query(operation, run)))
                : database.query(operation, run),
          }),
        );
        expect(sent).toHaveLength(1);
        yield* dispatchHookDeliveries();
        expect(sent).toHaveLength(1);
        expect(yield* Effect.promise(() => pending(id))).toBeNull();
      }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );

  it.effect(
    'cancels a queued retry when the creating token loses its grant on a private package',
    () =>
      Effect.gen(function* () {
        const { id, sent } = yield* Effect.promise(() =>
          fixture([503, 204], { restricted: true, creatorScopes: (name) => [['read', name]] }),
        );
        const watched = yield* Effect.promise(() =>
          testEnv.DB.prepare('SELECT created_by_token_id FROM npm_hooks WHERE id = ?')
            .bind(id)
            .first<{ created_by_token_id: string }>(),
        );
        yield* dispatchHookDeliveries();
        expect(sent).toHaveLength(1);
        expect(yield* Effect.promise(() => outcome(id))).toMatchObject({ attempts: 1 });
        yield* Effect.promise(() =>
          testEnv.DB.prepare('DELETE FROM npm_token_scopes WHERE token_id = ?')
            .bind(watched!.created_by_token_id)
            .run(),
        );
        yield* Effect.promise(() => due(id));
        yield* dispatchHookDeliveries();
        expect(sent).toHaveLength(1);
        expect(yield* Effect.promise(() => pending(id))).toBeNull();
      }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );

  it.effect('cancels a queued retry when the package was deleted', () =>
    Effect.gen(function* () {
      const { id, name, sent } = yield* Effect.promise(() => fixture([503, 204]));
      yield* dispatchHookDeliveries();
      const row = yield* Effect.promise(() => outcome(id));
      yield* Effect.promise(() =>
        testEnv.DB.prepare('DELETE FROM npm_packages WHERE name = ?').bind(name).run(),
      );
      yield* Effect.promise(() => due(id));
      yield* dispatchHookDeliveries();
      expect(sent.filter((delivery) => delivery.body === sent[0]?.body)).toHaveLength(1);
      expect(yield* Effect.promise(() => pending(id))).toBeNull();
      expect(yield* Effect.promise(() => payloadStored(row.payload_key))).toBe(false);
    }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );

  it.effect('removes queued retries and their stored bodies when the hook is deleted', () =>
    Effect.gen(function* () {
      const { id, creator, sent } = yield* Effect.promise(() => fixture([503, 204]));
      yield* dispatchHookDeliveries();
      const row = yield* Effect.promise(() => outcome(id));
      const response = yield* Effect.promise(() => hookRequest(creator, id, { method: 'DELETE' }));
      expect(response.status).toBe(200);
      expect(yield* Effect.promise(() => pending(id))).toBeNull();
      expect(yield* Effect.promise(() => payloadStored(row.payload_key))).toBe(false);
      yield* dispatchHookDeliveries();
      expect(sent).toHaveLength(1);
    }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );
});

describe('hook retry isolation', () => {
  it.effect('delivers once without retry state when the body cannot be stored, and moves on', () =>
    Effect.gen(function* () {
      const { id, sent } = yield* Effect.promise(() => fixture([503, 204]));
      const storage = yield* ObjectStorage;
      const exit = yield* Effect.exit(
        dispatchHookDeliveries().pipe(
          Effect.provideService(ObjectStorage, {
            ...storage,
            put: (key, value, options) =>
              key.startsWith(HOOK_PAYLOAD_PREFIX)
                ? Effect.fail(
                    new StorageError({ operation: 'put', key, cause: new Error('R2 unavailable') }),
                  )
                : storage.put(key, value, options),
          }),
        ),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(sent).toHaveLength(1);
      expect(yield* Effect.promise(() => pending(id))).toBeNull();
      const head = yield* Effect.promise(() =>
        testEnv.DB.prepare('SELECT max(seq) AS seq FROM npm_package_changes').first<{
          seq: number;
        }>(),
      );
      expect((yield* Effect.promise(() => hookStatus(id))).delivered_seq).toBe(head?.seq);
      yield* dispatchHookDeliveries();
      expect(sent).toHaveLength(1);
    }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );

  it.effect("keeps delivering other hooks when one hook's dispatch fails", () =>
    Effect.gen(function* () {
      yield* drain();
      const first = yield* Effect.promise(() => fixture([204]));
      const firstSent = first.sent;
      const second = yield* Effect.promise(() => fixture([204]));
      // The second fixture replaced the fetch stub; record both packages.
      const delivered: Array<string> = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const body = await new Request(input, init).text();
          for (const name of [first.name, second.name]) {
            if (body.includes(name)) {
              delivered.push(name);
            }
          }

          return new Response(null, { status: 204 });
        }),
      );
      expect(firstSent).toEqual([]);
      const database = yield* Database;
      let failed = false;
      const exit = yield* Effect.exit(
        dispatchHookDeliveries().pipe(
          Effect.provideService(Database, {
            ...database,
            query: (operation, run) => {
              if (operation === 'hooks.pendingChanges' && !failed) {
                failed = true;
                return Effect.fail(
                  new DatabaseError({ operation, cause: new Error('injected outage') }),
                );
              }

              return database.query(operation, run);
            },
          }),
        ),
      );
      // The failed hook kept its position and was delivered in a later round of the same run.
      expect(failed).toBe(true);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(delivered.toSorted()).toEqual([first.name, second.name].toSorted());
    }).pipe(Effect.provide(registryTestLayer(testEnv))),
  );

  it.live(
    "runs other owners' fresh deliveries while one owner's retries hang",
    () => {
      const slowName = `retry-slow-${crypto.randomUUID()}`;
      const fastName = `retry-fast-${crypto.randomUUID()}`;
      return Effect.gen(function* () {
        yield* drain();
        yield* Effect.promise(() => testEnv.DB.prepare('DELETE FROM npm_hook_deliveries').run());
        const slowOwner = yield* Effect.promise(() => seedToken(slowName));
        const fastOwner = yield* Effect.promise(() => seedToken(fastName));
        yield* Effect.promise(() => put(slowOwner, slowName, publishDocument(slowName, '0.0.1')));
        yield* Effect.promise(() => put(fastOwner, fastName, publishDocument(fastName, '0.0.1')));
        yield* drain();
        for (let index = 0; index < 4; index += 1) {
          yield* addHook(slowOwner, slowName, `https://hang.tarlane-test.com/${index}`);
        }

        yield* addHook(fastOwner, fastName, 'https://fast.tarlane-test.com/ok');
        const delivered: Array<string> = [];
        let hung = 0;
        vi.stubGlobal(
          'fetch',
          vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const request = new Request(input, init);
            if (new URL(request.url).hostname === 'hang.tarlane-test.com') {
              hung += 1;
              // Never answers until the delivery timeout aborts the request.
              return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
              });
            }

            delivered.push(decodeDeliveryEnvelope(await request.text()).name);
            return new Response(null, { status: 204 });
          }),
        );
        yield* Effect.promise(() => put(slowOwner, slowName, publishDocument(slowName, '1.0.0')));
        yield* dispatchHookDeliveries();
        expect(hung).toBe(4);
        const queued = yield* Effect.promise(() =>
          testEnv.DB.prepare('SELECT count(*) AS total FROM npm_hook_deliveries').first<{
            total: number;
          }>(),
        );
        expect(queued?.total).toBe(4);
        yield* Effect.promise(() =>
          testEnv.DB.prepare('UPDATE npm_hook_deliveries SET next_attempt_at = 0').run(),
        );

        yield* Effect.promise(() => put(fastOwner, fastName, publishDocument(fastName, '1.0.0')));
        const started = yield* Clock.currentTimeMillis;
        yield* dispatchHookDeliveries();

        expect(delivered.filter((name) => name === fastName)).toHaveLength(1);
        expect(hung).toBeGreaterThan(4);
        expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(DISPATCH_TEST_LIMIT_MS);
      }).pipe(Effect.provide(registryTestLayer(testEnv)));
    },
    60_000,
  );
});

/**
 * Upper bound for the hanging-retry dispatch run: one retry batch (one delivery timeout) plus the
 * fresh delivery, well under the start budget.
 */
const DISPATCH_TEST_LIMIT_MS = 15_000;

describe('hook delivery sweep', () => {
  it.effect(
    'deletes expired rows and their bodies a bounded number at a time, and keeps young ones',
    () => {
      const now = Math.floor(Date.now() / 1000);
      return Effect.gen(function* () {
        const { id } = yield* Effect.promise(() => fixture([204]));
        const old = now - MAX_DELIVERY_AGE_SECONDS - 10;
        const expired = yield* Effect.forEach(
          [1, 2, 3],
          () => Effect.promise(() => seedPending(id, old)),
          { concurrency: 3 },
        );
        const young = yield* Effect.promise(() => seedPending(id, now));
        const options = { rowLimit: 2, maxPages: 1, pageSize: 1000 };
        yield* sweepHookDeliveries(now, options);
        const remaining = () =>
          Effect.promise(() =>
            testEnv.DB.prepare('SELECT payload_key FROM npm_hook_deliveries WHERE hook_id = ?')
              .bind(id)
              .all<{ payload_key: string }>(),
          ).pipe(Effect.map((result) => result.results.map((row) => row.payload_key)));
        expect(yield* remaining()).toHaveLength(2);
        yield* sweepHookDeliveries(now, options);
        expect(yield* remaining()).toEqual([young]);
        for (const key of expired) {
          expect(yield* Effect.promise(() => payloadStored(key))).toBe(false);
        }

        expect(yield* Effect.promise(() => payloadStored(young))).toBe(true);
      }).pipe(Effect.provide(registryTestLayer(testEnv)));
    },
  );

  it.effect(
    'deletes stored bodies older than the maximum age plus grace, a bounded number of pages per run',
    () => {
      const now = Math.floor(Date.now() / 1000);
      const keys = [1, 2, 3].map(
        (index) => `${HOOK_PAYLOAD_PREFIX}orphan-${crypto.randomUUID()}-${index}`,
      );
      return Effect.gen(function* () {
        // Retire rows from earlier fixtures so this case measures only unreferenced bodies.
        yield* sweepHookDeliveries(now + 4 * 86_400, {
          rowLimit: 1000,
          maxPages: 100,
          pageSize: 1000,
        });
        yield* Effect.forEach(keys, (key) => Effect.promise(() => testEnv.BUCKET.put(key, '{}')), {
          concurrency: 3,
        });
        yield* sweepHookDeliveries(now, { rowLimit: 0, maxPages: 5, pageSize: 1000 });
        for (const key of keys) {
          expect(yield* Effect.promise(() => payloadStored(key))).toBe(true);
        }

        const later = now + MAX_DELIVERY_AGE_SECONDS + 2 * 24 * 60 * 60;
        const before = yield* countStoredPayloads();
        // One page of one object: the run deletes at most that object and keeps its place for the next run.
        yield* sweepHookDeliveries(later, { rowLimit: 0, maxPages: 1, pageSize: 1 });
        expect(yield* countStoredPayloads()).toBe(before - 1);
        expect(
          yield* Effect.promise(() => testEnv.BUCKET.head(HOOK_PAYLOAD_SWEEP_CURSOR_KEY)),
        ).not.toBeNull();
        yield* sweepHookDeliveries(later, { rowLimit: 0, maxPages: 100, pageSize: 1000 });
        expect(yield* countStoredPayloads()).toBe(0);
        for (const key of keys) {
          expect(yield* Effect.promise(() => payloadStored(key))).toBe(false);
        }
      }).pipe(Effect.provide(registryTestLayer(testEnv)));
    },
  );
});

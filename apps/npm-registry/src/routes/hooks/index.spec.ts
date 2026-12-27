import { Database, DatabaseError } from '@tarlane/db/d1';
import { applyD1Migrations } from 'cloudflare:test';
import { Effect, Schema } from 'effect';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { dispatchHookDeliveries } from '../../packages/hooks/index.ts';
import { testEnv } from '../../test/env.ts';
import {
  get,
  headers,
  publishDocument,
  put,
  seedOrganization,
  seedPublishGrant,
  seedToken,
} from '../../test/npm-fixtures.ts';
import { fetchWithRegistryAuthDisabled } from '../../test/registry-auth.ts';
import { runRegistry } from '../../test/run.ts';

// Each case replays a registry flow against the Workers runtime and takes one to two seconds alone; the default
// 5 second limit fails when the machine is busy. This file only, not the whole package.
vi.setConfig({ testTimeout: 30_000 });

const HookDeliveryChangeSchema = Schema.Struct({
  version: Schema.optionalKey(Schema.String),
  'dist-tag': Schema.optionalKey(Schema.String),
  deprecated: Schema.optionalKey(Schema.String),
  rev: Schema.optionalKey(Schema.String),
  seq: Schema.optionalKey(Schema.Number),
});

const HookDeliveryPayloadSchema = Schema.Struct({
  readme: Schema.optionalKey(Schema.String),
  versions: Schema.optionalKey(Schema.Record(Schema.String, Schema.JsonObject)),
});

const HookDeliveryEventSchema = Schema.Struct({
  event: Schema.String,
  name: Schema.String,
  type: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  time: Schema.optionalKey(Schema.Number),
  hookOwner: Schema.optionalKey(Schema.Struct({ username: Schema.String })),
  change: Schema.optionalKey(HookDeliveryChangeSchema),
  payload: Schema.optionalKey(Schema.NullOr(HookDeliveryPayloadSchema)),
});

type HookDeliveryEvent = typeof HookDeliveryEventSchema.Type;

function decodeHookEvent(text: string): HookDeliveryEvent {
  return Schema.decodeSync(Schema.fromJsonString(HookDeliveryEventSchema))(text);
}

/**
 * Runs dispatch until nothing is left to deliver.
 */
async function drain(): Promise<void> {
  if ((await runRegistry(testEnv, dispatchHookDeliveries())) > 0) {
    await drain();
  }
}

/**
 * Runs async steps strictly in sequence when ordering matters.
 */
async function runSequential<T>(
  items: ReadonlyArray<T>,
  step: (item: T) => Promise<void>,
  index = 0,
): Promise<void> {
  if (index >= items.length) {
    return;
  }

  const item = items[index];
  if (item !== undefined) {
    await step(item);
  }

  await runSequential(items, step, index + 1);
}

/**
 * Registers a hook with arbitrary JSON fields.
 */
function addRawHook(token: string, body: Record<string, string>): Promise<Response> {
  return fetchWithRegistryAuthDisabled(testEnv, '/-/npm/v1/hooks/hook', {
    method: 'POST',
    headers: headers(token),
    body: JSON.stringify({
      secret: 's',
      endpoint: 'https://hooks.tarlane-test.com/a',
      ...body,
    }),
  });
}

/**
 * Registers a package hook and returns the raw response.
 */
function addPackageHook(token: string, name: string, endpoint: string): Promise<Response> {
  return fetchWithRegistryAuthDisabled(testEnv, '/-/npm/v1/hooks/hook', {
    method: 'POST',
    headers: headers(token),
    body: JSON.stringify({ type: 'package', name, endpoint, secret: 's' }),
  });
}

/**
 * Registers a package hook and asserts it succeeded.
 */
async function addPackageHookChecked(token: string, name: string, endpoint: string): Promise<void> {
  const response = await addPackageHook(token, name, endpoint);
  expect(response.status).toBe(200);
}

/**
 * Publishes consecutive versions in order, one change each.
 */
async function publishVersions(token: string, name: string, count: number): Promise<void> {
  const indexes = Array.from({ length: count }, (_, index) => index);
  await runSequential(indexes, async (index) => {
    expect((await put(token, name, publishDocument(name, `1.0.${index}`))).status).toBe(200);
  });
}

/**
 * Reads the current revision used by npm for conditional writes.
 */
async function currentRev(admin: string, packageName: string): Promise<string> {
  const packument = await (
    await get(admin, `/${encodeURIComponent(packageName)}?write=true`)
  ).json<{ _rev: string }>();
  return packument._rev;
}

/**
 * Updates the deprecation message of version 1.0.0 via the packument write route.
 */
async function updateDeprecation(admin: string, name: string, message: string): Promise<void> {
  const packument = await (
    await get(admin, `/${encodeURIComponent(name)}?write=true`)
  ).json<{ versions: Record<string, { deprecated?: string }> }>();
  const v1 = packument.versions['1.0.0'];
  if (v1 !== undefined) {
    v1.deprecated = message;
  }

  const response = await put(admin, name, packument);
  expect(response.status).toBe(200);
}

/**
 * Registers a hook, runs the mutation, and returns the deliveries for the package.
 */
async function deliveriesFor(
  adminName: string,
  prepare: (admin: string, packageName: string) => Promise<void>,
  mutate: (admin: string, packageName: string) => Promise<void>,
): Promise<Array<HookDeliveryEvent>> {
  const admin = await seedToken(adminName);
  const packageName = `hook-event-${crypto.randomUUID()}`;
  await put(admin, packageName, publishDocument(packageName, '1.0.0'));
  await prepare(admin, packageName);
  await drain();

  await fetchWithRegistryAuthDisabled(testEnv, '/-/npm/v1/hooks/hook', {
    method: 'POST',
    headers: headers(admin),
    body: JSON.stringify({
      type: 'package',
      name: packageName,
      endpoint: 'https://hooks.tarlane-test.com/events',
      secret: 's',
    }),
  });
  const bodies: Array<string> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (input, init) => {
      bodies.push(await new Request(input, init).text());
      return new Response(null, { status: 204 });
    }),
  );
  await mutate(admin, packageName);
  await drain();

  return bodies.flatMap((body) => (body.includes(packageName) ? [decodeHookEvent(body)] : []));
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('hook routes', () => {
  it('adds, lists, updates, and removes hooks the way npm hook does', async () => {
    const admin = await seedToken('hooks-crud');
    const packageName = `hooked-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    const request = (path: string, init: RequestInit = {}) =>
      fetchWithRegistryAuthDisabled(testEnv, path, { ...init, headers: headers(admin) });
    const created = await request('/-/npm/v1/hooks/hook', {
      method: 'POST',
      body: JSON.stringify({
        type: 'package',
        name: packageName,
        endpoint: 'https://hooks.tarlane-test.com/a',
        secret: 's',
      }),
    });
    const hook = await created.json<{ id: string; name: string; type: string }>();
    const listed = await request(`/-/npm/v1/hooks?package=${encodeURIComponent(packageName)}`);
    const updated = await request(`/-/npm/v1/hooks/hook/${hook.id}`, {
      method: 'PUT',
      body: JSON.stringify({ endpoint: 'https://hooks.tarlane-test.com/b', secret: 't' }),
    });
    const removed = await request(`/-/npm/v1/hooks/hook/${hook.id}`, { method: 'DELETE' });
    const afterRemove = await request(`/-/npm/v1/hooks/hook/${hook.id}`);

    expect(created.status).toBe(200);
    expect(hook).toMatchObject({ name: packageName, type: 'package' });
    await expect(listed.json()).resolves.toMatchObject({ total: 1, objects: [{ id: hook.id }] });
    await expect(updated.json()).resolves.toMatchObject({
      endpoint: 'https://hooks.tarlane-test.com/b',
    });
    await expect(removed.json()).resolves.toMatchObject({ id: hook.id, deleted: true });
    expect(afterRemove.status).toBe(404);
  });

  it('filters shared-owner hooks by current token grants and restricts mutations to managers', async () => {
    const admin = await seedToken('hooks-grants-admin');
    const scoped = await seedToken('hooks-grants-scoped', { kind: 'automation' });
    const disabled = await seedToken('hooks-grants-disabled');
    await Promise.all(
      ['hooks-grants-scoped', 'hooks-grants-disabled'].map((name) =>
        testEnv.DB.prepare(
          'UPDATE npm_tokens SET owner_user_id = (SELECT owner_user_id FROM npm_tokens WHERE name = ?) WHERE name = ?',
        )
          .bind('hooks-grants-admin', name)
          .run(),
      ),
    );

    await testEnv.DB.prepare('UPDATE npm_tokens SET can_read = 0, can_publish = 0 WHERE name = ?')
      .bind('hooks-grants-disabled')
      .run();
    const watched = `hook-private-${crypto.randomUUID()}`;
    const unrelated = `hook-other-${crypto.randomUUID()}`;
    await put(admin, watched, { ...publishDocument(watched, '1.0.0'), access: 'restricted' });
    const created = await hookAuthRequest(admin, '/-/npm/v1/hooks/hook', {
      method: 'POST',
      body: JSON.stringify({
        type: 'package',
        name: watched,
        endpoint: 'https://hooks.tarlane-test.com/grants',
        secret: 'private-hook-secret',
      }),
    });
    const hook = await created.json<{ id: string }>();
    await testEnv.DB.prepare(
      "INSERT INTO npm_token_scopes (token_id, entity, action, target) SELECT id, 'package', 'read', ? FROM npm_tokens WHERE name = ?",
    )
      .bind(unrelated, 'hooks-grants-scoped')
      .run();
    const listed = await hookAuthRequest(scoped, '/-/npm/v1/hooks?limit=1');
    await expect(listed.json()).resolves.toMatchObject({ total: 0, objects: [] });
    const scopedStatuses = await Promise.all(
      (['GET', 'PUT', 'DELETE'] as const).map(async (method) => {
        const init: RequestInit =
          method === 'PUT'
            ? {
                method,
                body: JSON.stringify({ endpoint: 'https://hooks.tarlane-test.com/stolen' }),
              }
            : { method };
        return (await hookAuthRequest(scoped, `/-/npm/v1/hooks/hook/${hook.id}`, init)).status;
      }),
    );
    expect(scopedStatuses).toEqual([404, 404, 404]);

    expect((await hookAuthRequest(disabled, '/-/npm/v1/hooks?limit=1')).status).toBe(403);
    const disabledStatuses = await Promise.all(
      (['GET', 'PUT', 'DELETE'] as const).map(async (method) => {
        const init: RequestInit =
          method === 'PUT'
            ? {
                method,
                body: JSON.stringify({ endpoint: 'https://hooks.tarlane-test.com/stolen' }),
              }
            : { method };
        return (await hookAuthRequest(disabled, `/-/npm/v1/hooks/hook/${hook.id}`, init)).status;
      }),
    );
    expect(disabledStatuses).toEqual([403, 403, 403]);

    await testEnv.DB.prepare(
      'UPDATE npm_token_scopes SET target = ? WHERE token_id = (SELECT id FROM npm_tokens WHERE name = ?)',
    )
      .bind(watched, 'hooks-grants-scoped')
      .run();
    const readable = await hookAuthRequest(scoped, `/-/npm/v1/hooks/hook/${hook.id}`);
    expect(readable.status).toBe(200);
    await expect(readable.json()).resolves.toMatchObject({ id: hook.id, secret: '[redacted]' });
    const readableList = await hookAuthRequest(scoped, '/-/npm/v1/hooks?limit=1');
    await expect(readableList.json()).resolves.toMatchObject({
      total: 1,
      objects: [{ id: hook.id, secret: '[redacted]' }],
    });
    expect(
      (await hookAuthRequest(scoped, `/-/npm/v1/hooks/hook/${hook.id}`, { method: 'DELETE' }))
        .status,
    ).toBe(404);
    await testEnv.DB.prepare(
      "INSERT INTO npm_token_scopes (token_id, entity, action, target) SELECT token_id, entity, 'publish', target FROM npm_token_scopes WHERE token_id = (SELECT id FROM npm_tokens WHERE name = ?)",
    )
      .bind('hooks-grants-scoped')
      .run();
    expect(
      (await hookAuthRequest(scoped, `/-/npm/v1/hooks/hook/${hook.id}`, { method: 'DELETE' }))
        .status,
    ).toBe(200);
  });

  it('rejects owner hooks, plain http endpoints, and unreadable packages', async () => {
    const admin = await seedToken('hooks-invalid');
    const reader = await seedToken('hooks-reader', { kind: 'automation' });
    const packageName = `hooked-private-${crypto.randomUUID()}`;
    await put(admin, packageName, {
      ...publishDocument(packageName, '1.0.0'),
      access: 'restricted',
    });
    const owner = await addRawHook(admin, { type: 'owner', name: 'someone' });
    const http = await addRawHook(admin, {
      type: 'package',
      name: packageName,
      endpoint: 'http://hooks.tarlane-test.com/a',
    });
    const privateHosts = await Promise.all(
      [
        'https://127.0.0.1/a',
        'https://localhost/a',
        'https://169.254.169.254/latest',
        'https://user:pw@hooks.tarlane-test.com/a',
      ].map(
        async (endpoint) =>
          (await addRawHook(admin, { type: 'package', name: packageName, endpoint })).status,
      ),
    );
    const unreadable = await addRawHook(reader, { type: 'package', name: packageName });

    expect(owner.status).toBe(400);
    expect(http.status).toBe(400);
    expect(privateHosts).toEqual([400, 400, 400, 400]);
    expect(unreadable.status).toBe(404);
  });

  it('rejects read-only and oidc_session tokens across all hook routes before reading bodies', async () => {
    const admin = await seedToken('hooks-ro-admin');
    const readonlyToken = await seedToken('hooks-ro-token', { kind: 'automation' });
    const oidcToken = await seedToken('hooks-oidc-token', { kind: 'oidc_session' });
    await testEnv.DB.prepare(
      'UPDATE npm_tokens SET owner_user_id = (SELECT owner_user_id FROM npm_tokens WHERE name = ?), readonly = 1, can_publish = 0 WHERE name = ?',
    )
      .bind('hooks-ro-admin', 'hooks-ro-token')
      .run();

    const packageName = `hook-ro-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    await testEnv.DB.prepare(
      "INSERT INTO npm_token_scopes (token_id, entity, action, target) SELECT id, 'package', 'read', ? FROM npm_tokens WHERE name = ?",
    )
      .bind(packageName, 'hooks-ro-token')
      .run();

    const created = await hookAuthRequest(admin, '/-/npm/v1/hooks/hook', {
      method: 'POST',
      body: JSON.stringify({
        type: 'package',
        name: packageName,
        endpoint: 'https://hooks.tarlane-test.com/ro?token=secret-url',
        secret: 's',
      }),
    });
    expect(created.status).toBe(200);
    const hook = await created.json<{ id: string }>();

    const oversizedBody = JSON.stringify({ pad: 'a'.repeat(32 * 1024) });
    await Promise.all(
      [readonlyToken, oidcToken].map(async (token) => {
        const responses = await Promise.all([
          hookAuthRequest(token, '/-/npm/v1/hooks/hook', { method: 'POST', body: oversizedBody }),
          hookAuthRequest(token, `/-/npm/v1/hooks/hook/${hook.id}`, {
            method: 'PUT',
            body: oversizedBody,
          }),
          hookAuthRequest(token, '/-/npm/v1/hooks'),
          hookAuthRequest(token, `/-/npm/v1/hooks/hook/${hook.id}`),
          hookAuthRequest(token, `/-/npm/v1/hooks/hook/${hook.id}`, { method: 'DELETE' }),
        ]);
        expect(responses.map((response) => response.status)).toEqual([403, 403, 403, 403, 403]);
      }),
    );
  });

  it('caps hook request body size and field lengths on create and update', async () => {
    const admin = await seedToken('hooks-bounds-admin');
    const packageName = `hook-bounds-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));

    const created = await hookAuthRequest(admin, '/-/npm/v1/hooks/hook', {
      method: 'POST',
      body: JSON.stringify({
        type: 'package',
        name: packageName,
        endpoint: 'https://hooks.tarlane-test.com/bounds',
        secret: 's',
      }),
    });
    expect(created.status).toBe(200);
    const hook = await created.json<{ id: string }>();

    const tooLargeCreate = await hookAuthRequest(admin, '/-/npm/v1/hooks/hook', {
      method: 'POST',
      body: JSON.stringify({
        type: 'package',
        name: packageName,
        endpoint: `https://hooks.tarlane-test.com/${'a'.repeat(20 * 1024)}`,
        secret: 's',
      }),
    });
    const tooLargeUpdate = await hookAuthRequest(admin, `/-/npm/v1/hooks/hook/${hook.id}`, {
      method: 'PUT',
      body: JSON.stringify({ endpoint: `https://hooks.tarlane-test.com/${'a'.repeat(20 * 1024)}` }),
    });
    expect(tooLargeCreate.status).toBe(413);
    expect(tooLargeUpdate.status).toBe(413);

    const longName = await addRawHook(admin, { type: 'scope', name: `@${'a'.repeat(220)}` });
    const longEndpoint = await addRawHook(admin, {
      type: 'package',
      name: packageName,
      endpoint: `https://hooks.tarlane-test.com/${'a'.repeat(2050)}`,
    });
    const longSecret = await addRawHook(admin, {
      type: 'package',
      name: packageName,
      secret: 's'.repeat(300),
    });
    const longUpdateEndpoint = await hookAuthRequest(admin, `/-/npm/v1/hooks/hook/${hook.id}`, {
      method: 'PUT',
      body: JSON.stringify({ endpoint: `https://hooks.tarlane-test.com/${'a'.repeat(2050)}` }),
    });
    const longUpdateSecret = await hookAuthRequest(admin, `/-/npm/v1/hooks/hook/${hook.id}`, {
      method: 'PUT',
      body: JSON.stringify({ secret: 's'.repeat(300) }),
    });

    expect(longName.status).toBe(400);
    expect(longEndpoint.status).toBe(400);
    expect(longSecret.status).toBe(400);
    expect(longUpdateEndpoint.status).toBe(400);
    expect(longUpdateSecret.status).toBe(400);
  });

  it('rebinds created_by_token_id on update so revoking the updating token stops deliveries', async () => {
    const creatorName = `hooks-rebind-t1-${crypto.randomUUID()}`;
    const updaterName = `hooks-rebind-t2-${crypto.randomUUID()}`;
    const creator = await seedToken(creatorName);
    const updater = await seedToken(updaterName);
    await testEnv.DB.prepare(
      'UPDATE npm_tokens SET owner_user_id = (SELECT owner_user_id FROM npm_tokens WHERE name = ?) WHERE name = ?',
    )
      .bind(creatorName, updaterName)
      .run();

    const packageName = `hook-rebind-${crypto.randomUUID()}`;
    await put(creator, packageName, {
      ...publishDocument(packageName, '1.0.0'),
      access: 'restricted',
    });
    await drain();

    const created = await hookAuthRequest(creator, '/-/npm/v1/hooks/hook', {
      method: 'POST',
      body: JSON.stringify({
        type: 'package',
        name: packageName,
        endpoint: 'https://hooks.tarlane-test.com/original',
        secret: 's1',
      }),
    });
    expect(created.status).toBe(200);
    const hook = await created.json<{ id: string }>();
    const updated = await hookAuthRequest(updater, `/-/npm/v1/hooks/hook/${hook.id}`, {
      method: 'PUT',
      body: JSON.stringify({
        endpoint: 'https://hooks.tarlane-test.com/hijacked',
        secret: 's2',
      }),
    });
    expect(updated.status).toBe(200);

    await testEnv.DB.prepare('UPDATE npm_tokens SET revoked_at = unixepoch() WHERE name = ?')
      .bind(updaterName)
      .run();

    const bodies: Array<string> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        bodies.push(await new Request(input, init).text());
        return new Response(null, { status: 204 });
      }),
    );

    await put(creator, packageName, publishDocument(packageName, '1.0.1'));
    await drain();

    expect(bodies.filter((body) => body.includes(packageName))).toEqual([]);
  });

  it('delivers one signed notification per change', async () => {
    const admin = await seedToken('hooks-deliver');
    const packageName = `hooked-deliver-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    await runRegistry(testEnv, dispatchHookDeliveries());
    await fetchWithRegistryAuthDisabled(testEnv, '/-/npm/v1/hooks/hook', {
      method: 'POST',
      headers: headers(admin),
      body: JSON.stringify({
        type: 'package',
        name: packageName,
        endpoint: 'https://hooks.tarlane-test.com/x',
        secret: 'shh',
      }),
    });
    const deliveries: Array<{ body: string; signature: string | null }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        const request = new Request(input, init);
        deliveries.push({
          body: await request.text(),
          signature: request.headers.get('x-npm-signature'),
        });
        return new Response(null, { status: 204 });
      }),
    );

    await put(admin, packageName, publishDocument(packageName, '1.0.1'));
    await drain();

    await runRegistry(testEnv, dispatchHookDeliveries());

    const ours = deliveries.filter((delivery) => delivery.body.includes(packageName));
    expect(ours).toHaveLength(1);
    const event = decodeHookEvent(ours[0]?.body ?? '{}');
    expect(event).toMatchObject({
      event: 'package:publish',
      name: packageName,
      type: 'package',
      version: '1.0.0',
      hookOwner: { username: 'hooks-deliver' },
      change: { version: '1.0.1', 'dist-tag': 'latest' },
    });
    expect(event.payload?.versions?.['1.0.1']).toBeDefined();
    expect(typeof event.time).toBe('number');
    expect(ours[0]?.signature).toBe(`sha256=${await hmac('shh', ours[0]?.body ?? '')}`);
  });
});

describe('hook event contract', () => {
  it('reports dist-tag additions', async () => {
    const [event, ...rest] = await deliveriesFor(
      'hook-events-tag',
      () => Promise.resolve(),
      async (admin, name) => {
        await fetchWithRegistryAuthDisabled(
          testEnv,
          `/-/package/${encodeURIComponent(name)}/dist-tags/beta`,
          {
            method: 'PUT',
            headers: headers(admin),
            body: JSON.stringify('1.0.0'),
          },
        );
      },
    );
    expect(rest).toEqual([]);
    expect(event).toMatchObject({
      event: 'package:dist-tag',
      change: { 'dist-tag': 'beta', version: '1.0.0' },
    });
  });

  it('reports dist-tag removals', async () => {
    const [event] = await deliveriesFor(
      'hook-events-tag-rm',
      async (admin, name) => {
        await fetchWithRegistryAuthDisabled(
          testEnv,
          `/-/package/${encodeURIComponent(name)}/dist-tags/beta`,
          {
            method: 'PUT',
            headers: headers(admin),
            body: JSON.stringify('1.0.0'),
          },
        );
      },
      async (admin, name) => {
        await fetchWithRegistryAuthDisabled(
          testEnv,
          `/-/package/${encodeURIComponent(name)}/dist-tags/beta`,
          {
            method: 'DELETE',
            headers: headers(admin),
          },
        );
      },
    );
    expect(event).toMatchObject({ event: 'package:dist-tag-rm', change: { 'dist-tag': 'beta' } });
  });

  it('reports deprecations and removals of deprecations', async () => {
    const [deprecated] = await deliveriesFor(
      'hook-events-deprecate',
      () => Promise.resolve(),
      (admin, name) => updateDeprecation(admin, name, 'use something else'),
    );
    const [undeprecated] = await deliveriesFor(
      'hook-events-undeprecate',
      (admin, name) => updateDeprecation(admin, name, 'old'),
      (admin, name) => updateDeprecation(admin, name, ''),
    );
    expect(deprecated).toMatchObject({
      event: 'package:deprecated',
      change: { deprecated: '1.0.0' },
    });
    expect(undeprecated).toMatchObject({
      event: 'package:undeprecated',
      change: { deprecated: '1.0.0' },
    });
  });

  it('reports unpublishes with a null payload once no version remains', async () => {
    const [event] = await deliveriesFor(
      'hook-events-unpublish',
      () => Promise.resolve(),
      async (admin, name) => {
        const response = await fetchWithRegistryAuthDisabled(
          testEnv,
          `/${encodeURIComponent(name)}/-rev/${await currentRev(admin, name)}`,
          { method: 'DELETE', headers: headers(admin) },
        );
        expect(response.status).toBe(200);
      },
    );
    expect(event).toMatchObject({
      event: 'package:unpublish',
      change: { version: '1.0.0' },
      payload: null,
    });
  });

  it('reports other revision bumps as package:change and ignores stale events', async () => {
    const events = await deliveriesFor(
      'hook-events-stale',
      () => Promise.resolve(),
      async (admin, name) => {
        // The publish below records an event; the later bump does not set one.
        await put(admin, name, publishDocument(name, '1.0.1'));
        await testEnv.DB.prepare(
          "UPDATE npm_packages SET visibility = 'private', metadata_rev = '99-ffff' WHERE name = ?",
        )
          .bind(name)
          .run();
      },
    );
    expect(events.map((event) => event.event)).toEqual(['package:publish', 'package:change']);
    expect(events[1]).toMatchObject({ change: { rev: '99-ffff' } });
    expect(events[1]?.change?.version).toBeUndefined();
  });

  it('drops READMEs from payloads above one MiB', async () => {
    const [event] = await deliveriesFor(
      'hook-events-cap',
      () => Promise.resolve(),
      async (admin, name) => {
        const base = publishDocument(name, '1.0.1');
        const document = {
          ...base,
          readme: 'x'.repeat(1_100_000),
          versions: {
            '1.0.1': {
              ...base.versions['1.0.1'],
              readme: 'y'.repeat(1_100_000),
            },
          },
        };
        await put(admin, name, document);
      },
    );
    expect(event?.event).toBe('package:publish');
    expect(event?.payload?.readme).toBeUndefined();
    expect(event?.payload?.versions?.['1.0.1']?.readme).toBeUndefined();
    expect(event?.payload?.versions?.['1.0.1']).toBeDefined();
  });
});

describe('hook delivery responses', () => {
  it('records a redirect as the delivery result without following it and releases the body', async () => {
    const admin = await seedToken('hooks-redirect');
    await drain();

    const packageName = `hooked-redirect-${crypto.randomUUID()}`;
    const endpoint = `https://hooks.tarlane-test.com/redirect-${crypto.randomUUID()}`;
    await fetchWithRegistryAuthDisabled(testEnv, '/-/npm/v1/hooks/hook', {
      method: 'POST',
      headers: headers(admin),
      body: JSON.stringify({ type: 'package', name: packageName, endpoint, secret: 's' }),
    });
    const requested: Array<string> = [];
    let cancelled = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        requested.push(String(input instanceof Request ? input.url : input));
        return new Response(
          new ReadableStream({
            pull(controller) {
              controller.enqueue(new TextEncoder().encode('moved'));
            },
            cancel() {
              cancelled += 1;
            },
          }),
          { status: 302, headers: { Location: 'https://elsewhere.tarlane-test.com/collect' } },
        );
      }),
    );

    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    await drain();

    expect(requested.filter((url) => url.includes('elsewhere'))).toEqual([]);
    expect(requested.filter((url) => url === endpoint)).toHaveLength(1);
    expect(cancelled).toBeGreaterThanOrEqual(1);
    const row = await testEnv.DB.prepare(
      'SELECT last_response_code FROM npm_hooks WHERE endpoint = ?',
    )
      .bind(endpoint)
      .first<{ last_response_code: number }>();
    expect(row?.last_response_code).toBe(302);
  });
});

describe('hook dispatch recovery', () => {
  it.each(['hooks.pending', 'hooks.pendingChanges', 'hooks.claim'])(
    'retains pending changes after %s fails and delivers on retry',
    async (failureOperation) => {
      const admin = await seedToken('hooks-recovery');
      await drain();

      const name = `hook-recovery-${crypto.randomUUID()}`;
      await fetchWithRegistryAuthDisabled(testEnv, '/-/npm/v1/hooks/hook', {
        method: 'POST',
        headers: headers(admin),
        body: JSON.stringify({
          type: 'package',
          name,
          endpoint: 'https://hooks.tarlane-test.com/recovery',
          secret: 's',
        }),
      });
      expect((await put(admin, name, publishDocument(name, '1.0.0'))).status).toBe(200);
      const positionBefore = await testEnv.DB.prepare(
        'SELECT delivered_seq FROM npm_hooks WHERE name = ?',
      )
        .bind(name)
        .first<{ delivered_seq: number }>();
      const bodies: Array<string> = [];
      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>(async (input, init) => {
          bodies.push(await new Request(input, init).text());
          return new Response(null, { status: 204 });
        }),
      );
      const failed = await runRegistry(
        testEnv,
        Database.use((database) =>
          Effect.exit(
            dispatchHookDeliveries().pipe(
              Effect.provideService(Database, {
                ...database,
                query: (operation, run) =>
                  operation === failureOperation
                    ? Effect.fail(
                        new DatabaseError({
                          operation,
                          cause: new Error('injected transient outage'),
                        }),
                      )
                    : database.query(operation, run),
              }),
            ),
          ),
        ),
      );
      // A failure of the shared round query fails the run; one inside a single hook's work is isolated to that hook.
      expect(failed._tag).toBe(failureOperation === 'hooks.pending' ? 'Failure' : 'Success');
      expect(
        await testEnv.DB.prepare('SELECT delivered_seq FROM npm_hooks WHERE name = ?')
          .bind(name)
          .first(),
      ).toEqual(positionBefore);
      bodies.length = 0;
      await drain();

      expect(bodies.filter((body) => body.includes(name))).toHaveLength(1);
    },
  );
});

describe('hook delivery isolation', () => {
  it('delivers to healthy hooks while another endpoint hangs, and records the hang as a failure', async () => {
    const admin = await seedToken('hooks-isolation');
    await drain();

    const name = `hook-isolation-${crypto.randomUUID()}`;
    expect((await addPackageHook(admin, name, 'https://hang.tarlane-test.com/slow')).status).toBe(
      200,
    );
    expect((await addPackageHook(admin, name, 'https://fast.tarlane-test.com/ok')).status).toBe(
      200,
    );
    expect((await addPackageHook(admin, name, 'https://fast2.tarlane-test.com/ok')).status).toBe(
      200,
    );
    expect((await put(admin, name, publishDocument(name, '1.0.0'))).status).toBe(200);
    const delivered: Array<string> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        const request = new Request(input, init);
        if (new URL(request.url).hostname === 'hang.tarlane-test.com') {
          // Never answers until the delivery timeout aborts the request.
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          });
        }

        delivered.push(new URL(request.url).hostname);
        return new Response(null, { status: 204 });
      }),
    );

    const started = Date.now();
    await drain();

    expect(delivered.toSorted()).toEqual(['fast.tarlane-test.com', 'fast2.tarlane-test.com']);
    expect(Date.now() - started).toBeLessThan(12_000);
    const slow = await testEnv.DB.prepare(
      'SELECT last_response_code FROM npm_hooks WHERE endpoint = ?',
    )
      .bind('https://hang.tarlane-test.com/slow')
      .first<{ last_response_code: number }>();
    expect(slow?.last_response_code).toBe(0);
    const fast = await testEnv.DB.prepare(
      'SELECT last_response_code FROM npm_hooks WHERE endpoint = ?',
    )
      .bind('https://fast.tarlane-test.com/ok')
      .first<{ last_response_code: number }>();
    expect(fast?.last_response_code).toBe(204);
  }, 30_000);

  it('caps hooks per user and package but not per package overall', async () => {
    const admin = await seedToken('hooks-cap-admin');
    const other = await seedToken('hooks-cap-other');
    const name = `hook-cap-${crypto.randomUUID()}`;
    await put(admin, name, publishDocument(name, '1.0.0'));
    await runSequential([0, 1, 2, 3, 4], async (index) => {
      expect(
        (await addPackageHook(admin, name, `https://cap.tarlane-test.com/${index}`)).status,
      ).toBe(200);
    });

    const sixth = await addPackageHook(admin, name, 'https://cap.tarlane-test.com/6');
    expect(sixth.status).toBe(400);
    await expect(sixth.json()).resolves.toMatchObject({
      error: 'a user can register at most 5 hooks per package or scope',
    });
    expect((await addPackageHook(other, name, 'https://cap.tarlane-test.com/other')).status).toBe(
      200,
    );

    const insert = testEnv.DB.prepare(
      "INSERT INTO npm_hooks (id, type, name, endpoint, secret) VALUES (?, 'package', ?, 'https://cap.tarlane-test.com/x', 's')",
    );
    await testEnv.DB.batch(
      Array.from({ length: 60 }, () => insert.bind(`hook_${crypto.randomUUID()}`, name)),
    );
    // Other members' hooks never exhaust a target for someone else.
    const third = await seedToken('hooks-cap-third');
    expect((await addPackageHook(third, name, 'https://cap.tarlane-test.com/third')).status).toBe(
      200,
    );
  });

  it('keeps the per-package cap atomic under concurrent creation', async () => {
    const admin = await seedToken('hooks-cap-race');
    const name = `hook-cap-race-${crypto.randomUUID()}`;
    await put(admin, name, publishDocument(name, '1.0.0'));

    const results = await Promise.all(
      Array.from({ length: 9 }, (_, index) =>
        addPackageHook(admin, name, `https://cap.tarlane-test.com/race-${index}`),
      ),
    );
    expect(results.filter((response) => response.status === 200)).toHaveLength(5);
    expect(results.filter((response) => response.status === 400)).toHaveLength(4);
    const stored = await testEnv.DB.prepare(
      'SELECT count(*) AS total FROM npm_hooks WHERE name = ?',
    )
      .bind(name)
      .first<{ total: number }>();
    expect(stored?.total).toBe(5);
  });

  it('caps the hooks of one user overall', async () => {
    const admin = await seedToken('hooks-cap-total');
    const packages = Array.from({ length: 21 }, () => `hook-cap-total-${crypto.randomUUID()}`);
    await runSequential(packages, async (name) => {
      await put(admin, name, publishDocument(name, '1.0.0'));
    });

    const hookPairs = packages
      .slice(0, 20)
      .flatMap((name) => [0, 1, 2, 3, 4].map((index) => ({ name, index })));
    await runSequential(hookPairs, async ({ name, index }) => {
      expect(
        (await addPackageHook(admin, name, `https://cap.tarlane-test.com/t${index}`)).status,
      ).toBe(200);
    });

    const over = await addPackageHook(
      admin,
      packages[20] ?? '',
      'https://cap.tarlane-test.com/over',
    );
    expect(over.status).toBe(400);
    await expect(over.json()).resolves.toMatchObject({
      error: 'a user can register at most 100 hooks',
    });
  }, 60_000);
});

describe('hook delivery positions', () => {
  it('does not replay history to a new hook', async () => {
    const admin = await seedToken('hooks-position-new');
    const name = `hook-position-new-${crypto.randomUUID()}`;
    await publishVersions(admin, name, 3);
    await drain();
    const bodies: Array<string> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        bodies.push(await new Request(input, init).text());
        return new Response(null, { status: 204 });
      }),
    );

    await addPackageHookChecked(admin, name, 'https://hooks.tarlane-test.com/new');
    await drain();
    expect(bodies.filter((body) => body.includes(name))).toEqual([]);

    await put(admin, name, publishDocument(name, '2.0.0'));
    await drain();
    expect(bodies.filter((body) => body.includes(name))).toHaveLength(1);
  });

  it('lets a hanging endpoint delay only its own hook, even with a backlog', async () => {
    const slowOwner = await seedToken('hooks-position-slow');
    const fastOwner = await seedToken('hooks-position-fast');
    const slowName = `hook-position-slow-${crypto.randomUUID()}`;
    const fastName = `hook-position-fast-${crypto.randomUUID()}`;
    await publishVersions(slowOwner, slowName, 1);
    await publishVersions(fastOwner, fastName, 1);
    await drain();
    await addPackageHookChecked(slowOwner, slowName, 'https://hang.tarlane-test.com/slow');
    await addPackageHookChecked(fastOwner, fastName, 'https://fast.tarlane-test.com/ok');
    const delivered: Array<string> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        const request = new Request(input, init);
        if (new URL(request.url).hostname === 'hang.tarlane-test.com') {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          });
        }

        delivered.push(decodeHookEvent(await request.text()).name);
        return new Response(null, { status: 204 });
      }),
    );
    await runSequential([1, 2, 3, 4], async (index) => {
      await put(slowOwner, slowName, publishDocument(slowName, `1.1.${index}`));
      await put(fastOwner, fastName, publishDocument(fastName, `1.1.${index}`));
    });

    const started = Date.now();
    await runRegistry(testEnv, dispatchHookDeliveries());

    // One run delivered the other owner's whole backlog while the slow hook
    // spent its own budget, and its position moved past what it attempted.
    expect(delivered.filter((name) => name === fastName)).toHaveLength(4);
    expect(Date.now() - started).toBeLessThan(25_000);
    const slow = await testEnv.DB.prepare('SELECT last_response_code FROM npm_hooks WHERE name = ?')
      .bind(slowName)
      .first<{ last_response_code: number }>();
    expect(slow?.last_response_code).toBe(0);
    await drain();
    expect(delivered.filter((name) => name === fastName)).toHaveLength(4);
  }, 60_000);

  it('does not deliver a change twice when dispatchers run concurrently', async () => {
    const admin = await seedToken('hooks-position-race');
    const name = `hook-position-race-${crypto.randomUUID()}`;
    await publishVersions(admin, name, 1);
    await drain();
    await addPackageHookChecked(admin, name, 'https://hooks.tarlane-test.com/race');
    const seqs: Array<number> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        const event = decodeHookEvent(await new Request(input, init).text());
        if (event.name === name && event.change?.seq !== undefined) {
          seqs.push(event.change.seq);
        }

        return new Response(null, { status: 204 });
      }),
    );
    await runSequential([1, 2, 3, 4], async (index) => {
      await put(admin, name, publishDocument(name, `1.1.${index}`));
    });

    await Promise.all([
      runRegistry(testEnv, dispatchHookDeliveries()),
      runRegistry(testEnv, dispatchHookDeliveries()),
      runRegistry(testEnv, dispatchHookDeliveries()),
    ]);
    await drain();

    expect(seqs).toHaveLength(4);
    expect(new Set(seqs).size).toBe(4);
    expect(seqs).toEqual(seqs.toSorted((left, right) => left - right));
  });

  it('delivers scope hooks only for packages of that scope', async () => {
    const admin = await seedToken('hooks-position-scope');
    const scope = `@hookscope${crypto.randomUUID().slice(0, 8)}`;
    const inside = `${scope}/a`;
    const outside = `${scope}x/a`;
    await Promise.all(
      [scope, `${scope}x`].map(async (organizationScope) => {
        await seedOrganization(organizationScope);
        await seedPublishGrant(admin, { organizationScope });
      }),
    );

    await publishVersions(admin, inside, 1);
    await publishVersions(admin, outside, 1);
    await drain();
    const response = await fetchWithRegistryAuthDisabled(testEnv, '/-/npm/v1/hooks/hook', {
      method: 'POST',
      headers: headers(admin),
      body: JSON.stringify({
        type: 'scope',
        name: scope,
        endpoint: 'https://hooks.tarlane-test.com/scope',
        secret: 's',
      }),
    });
    expect(response.status).toBe(200);
    const names: Array<string> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        names.push(decodeHookEvent(await new Request(input, init).text()).name);
        return new Response(null, { status: 204 });
      }),
    );

    await put(admin, outside, publishDocument(outside, '1.0.1'));
    await put(admin, inside, publishDocument(inside, '1.0.1'));
    await drain();

    expect(names.filter((name) => name.startsWith(scope))).toEqual([inside]);
  });
});

describe('hook delivery authorization', () => {
  it('stops delivering once the creating token is revoked', async () => {
    const admin = await seedToken('hooks-revoke-admin');
    const packageName = `hooked-revoke-${crypto.randomUUID()}`;
    await put(admin, packageName, {
      ...publishDocument(packageName, '1.0.0'),
      access: 'restricted',
    });
    await drain();

    await fetchWithRegistryAuthDisabled(testEnv, '/-/npm/v1/hooks/hook', {
      method: 'POST',
      headers: headers(admin),
      body: JSON.stringify({
        type: 'package',
        name: packageName,
        endpoint: 'https://hooks.tarlane-test.com/r',
        secret: 's',
      }),
    });
    const bodies: Array<string> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        bodies.push(await new Request(input, init).text());
        return new Response(null, { status: 204 });
      }),
    );

    await testEnv.DB.prepare('UPDATE npm_tokens SET revoked_at = unixepoch() WHERE name = ?')
      .bind('hooks-revoke-admin')
      .run();
    const other = await seedToken('hooks-revoke-publisher');
    await put(other, packageName, publishDocument(packageName, '1.0.1'));
    await drain();

    expect(bodies.filter((body) => body.includes(packageName))).toEqual([]);
  });
});

describe('change feed and package index', () => {
  it('lists changes after a sequence and the legacy package index', async () => {
    const admin = await seedToken('changes');
    const head = await (
      await fetchWithRegistryAuthDisabled(testEnv, '/_changes?since=now', {
        headers: headers(admin),
      })
    ).json<{ last_seq: number }>();
    const packageName = `changed-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));

    const changes = await (
      await fetchWithRegistryAuthDisabled(testEnv, `/_changes?since=${head.last_seq}`, {
        headers: headers(admin),
      })
    ).json<{ results: Array<{ id: string; seq: number }>; last_seq: number }>();
    const all = await (
      await fetchWithRegistryAuthDisabled(testEnv, '/-/all', { headers: headers(admin) })
    ).json<Schema.JsonObject>();

    expect(changes.results.some((change) => change.id === packageName)).toBe(true);
    expect(changes.last_seq).toBeGreaterThan(head.last_seq);
    expect(all[packageName]).toMatchObject({ name: packageName, 'dist-tags': { latest: '1.0.0' } });
  });

  it('hides private packages from callers that cannot read them', async () => {
    const admin = await seedToken('changes-private-admin');
    const stranger = await seedToken('changes-private-stranger', { kind: 'automation' });
    const packageName = `changed-private-${crypto.randomUUID()}`;
    await put(admin, packageName, {
      ...publishDocument(packageName, '1.0.0'),
      access: 'restricted',
    });

    const changes = await (
      await fetchWithRegistryAuthDisabled(testEnv, '/_changes?since=0&limit=1000', {
        headers: headers(stranger),
      })
    ).json<{ results: Array<{ id: string }> }>();
    const all = await (
      await fetchWithRegistryAuthDisabled(testEnv, '/-/all', { headers: headers(stranger) })
    ).json<Schema.JsonObject>();

    expect(changes.results.some((change) => change.id === packageName)).toBe(false);
    expect(all[packageName]).toBeUndefined();
  });
});

/**
 * Sends an authenticated JSON request to a hooks route with registry auth disabled.
 */
function hookAuthRequest(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  return fetchWithRegistryAuthDisabled(testEnv, path, { ...init, headers: headers(token) });
}

/**
 * Hex HMAC-SHA256.
 */
async function hmac(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)),
  );
  return [...signature].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

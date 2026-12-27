import { it } from '@effect/vitest';
import { PublicDns } from '@tarlane/net/effect';
import { applyD1Migrations } from 'cloudflare:test';
import { Effect, Layer } from 'effect';
import { afterEach, beforeAll, expect, vi } from 'vitest';

import { testEnv } from '../../test/env.ts';
import { headers, publishDocument, put, seedToken } from '../../test/npm-fixtures.ts';
import { fetchWithRegistryAuthDisabled } from '../../test/registry-auth.ts';
import { registryTestLayer } from '../../test/run.ts';
import { UpstreamHttp } from '../../upstreams/http.ts';
import { dispatchHookDeliveries } from './index.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Publishes a package with a hook, then publishes a change for the hook to deliver.
 */
async function seedChangedPackageWithHook(host: string): Promise<string> {
  const name = `hook-address-${crypto.randomUUID()}`;
  const admin = await seedToken(name);
  await put(admin, name, publishDocument(name, '1.0.0'));
  const created = await fetchWithRegistryAuthDisabled(testEnv, '/-/npm/v1/hooks/hook', {
    method: 'POST',
    headers: headers(admin),
    body: JSON.stringify({ type: 'package', name, endpoint: `https://${host}/hook`, secret: 's' }),
  });
  expect(created.status).toBe(200);
  await put(admin, name, publishDocument(name, '1.1.0'));
  return name;
}

it.live.each([
  { addresses: ['10.0.0.5'], sent: 0 },
  { addresses: ['104.16.0.1', '169.254.169.254'], sent: 0 },
  { addresses: ['104.16.0.1'], sent: 1 },
])('sends $sent requests to a hostname that resolves to $addresses', ({ addresses, sent }) => {
  const host = `${crypto.randomUUID()}.tarlane-test.com`;
  return Effect.gen(function* () {
    const requested = new Array<string>();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        requested.push(new URL(new Request(input, init).url).hostname);
        return new Response(null, { status: 204 });
      }),
    );
    yield* Effect.promise(() => seedChangedPackageWithHook(host));
    const upstreamHttp = UpstreamHttp.layer.pipe(
      Layer.provide(PublicDns.layerStatic({ [host]: addresses })),
    );
    yield* dispatchHookDeliveries().pipe(
      Effect.provide(Layer.provideMerge(upstreamHttp, registryTestLayer(testEnv))),
    );
    expect(requested).toHaveLength(sent);
  });
});

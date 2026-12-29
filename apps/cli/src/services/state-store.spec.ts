import { describe, expect, it } from '@effect/vitest';
import { Effect, Layer } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ResolvedCloudflareTarget } from './auth.ts';

import {
  assertUsableStateStore,
  EXPECTED_STATE_STORE_VERSION,
  liveReadStateStore,
} from './state-store.ts';

const ACCOUNT = '0123456789abcdef0123456789abcdef';

const target: ResolvedCloudflareTarget = {
  accountId: ACCOUNT,
  authMethod: 'api_token',
  profileName: undefined,
  getAuthHeaders: Effect.succeed({ Authorization: 'Bearer dummy' }),
  getCloudflareProviderEnv: Effect.succeed({
    CI: 'true',
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
    CLOUDFLARE_API_TOKEN: 'dummy',
  }),
};

/**
 * Reads the store status from a stubbed Cloudflare response and records the requested URLs.
 */
function readStatus(response: () => Response, urls: Array<string> = []) {
  const stub: typeof fetch = (input) => {
    urls.push(input instanceof Request ? input.url : String(input));
    return Promise.resolve(response());
  };
  return Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    return yield* liveReadStateStore(client, target);
  }).pipe(
    Effect.provide(
      FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, stub))),
    ),
  );
}

/**
 * Settings of a Worker with the given recorded store version.
 */
function settings(version?: string) {
  const versionBinding =
    version === undefined
      ? []
      : [{ type: 'plain_text', name: 'ALCHEMY_STATE_STORE_VERSION', text: version }];
  return () =>
    Response.json({
      success: true,
      result: { bindings: [{ type: 'secret_text', name: 'TOKEN' }, ...versionBinding] },
    });
}

describe('state store status', () => {
  it('expects the version that the installed Alchemy release uses', () => {
    const entry = import.meta.resolve('@alchemy.run/cloudflare');
    const source = readFileSync(
      join(dirname(fileURLToPath(entry)), '../src/StateStore/Api.ts'),
      'utf8',
    );
    expect(/STATE_STORE_VERSION = (\d+) as const/u.exec(source)?.[1]).toBe(
      String(EXPECTED_STATE_STORE_VERSION),
    );
  });

  it.effect("reads Tarlane's own store and never the shared Alchemy store", () =>
    Effect.gen(function* () {
      const urls: Array<string> = [];
      yield* readStatus(settings(String(EXPECTED_STATE_STORE_VERSION)), urls);
      expect(urls).toEqual([
        `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/tarlane-state-store/settings`,
      ]);
    }),
  );

  it.effect('tells absent, current, older and newer stores apart', () =>
    Effect.gen(function* () {
      expect(yield* readStatus(() => Response.json({}, { status: 404 }))).toEqual({
        kind: 'absent',
      });
      expect(yield* readStatus(settings(String(EXPECTED_STATE_STORE_VERSION)))).toEqual({
        kind: 'current',
      });
      expect(yield* readStatus(settings('8'))).toEqual({ kind: 'outdated', version: 8 });
      expect(yield* readStatus(settings('10'))).toEqual({ kind: 'newer', version: 10 });
    }),
  );

  it.effect('refuses a Worker of that name that is not a state store', () =>
    Effect.gen(function* () {
      for (const response of [settings(), settings('v9'), () => new Response('not json')]) {
        const error = yield* Effect.flip(readStatus(response));
        expect(error.reason).toBe('state_error');
        expect(error.guidance).toContain('unrelated Worker');
      }
    }),
  );

  it.effect.each([
    [500, 'state_error'],
    [429, 'state_error'],
    [302, 'state_error'],
    [401, 'auth_failed'],
    [403, 'auth_failed'],
  ] as const)('fails closed on HTTP %i', ([status, reason]) =>
    Effect.gen(function* () {
      const headers = new Headers(status === 302 ? { location: 'https://evil.example' } : {});
      const error = yield* Effect.flip(readStatus(() => new Response('', { status, headers })));
      expect(error.reason).toBe(reason);
    }),
  );

  it.effect('says which CLI or command can use an unusable store', () =>
    Effect.gen(function* () {
      const outdated = yield* Effect.flip(assertUsableStateStore({ kind: 'outdated', version: 8 }));
      expect(outdated.guidance).toContain('tarlane upgrade');
      const newer = yield* Effect.flip(assertUsableStateStore({ kind: 'newer', version: 10 }));
      expect(newer.guidance).toContain('@tarlane/cli');
      yield* assertUsableStateStore({ kind: 'current' });
    }),
  );
});

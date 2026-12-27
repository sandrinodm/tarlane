import { applyD1Migrations } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../env.ts';

import { testEnv } from '../../test/env.ts';
import { headers, publishDocument, put, seedToken } from '../../test/npm-fixtures.ts';
import { fetchApp } from '../../test/registry-auth.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * The test bindings with a recorder for download events.
 */
function countingEnv(requireAuth: 'true' | 'false' = 'true') {
  const downloads = new Array<AnalyticsEngineDataPoint | undefined>();
  const env: Env = {
    ...testEnv,
    REGISTRY_REQUIRE_AUTH: requireAuth,
    DOWNLOADS: {
      writeDataPoint: (point) => {
        downloads.push(point);
      },
    },
  };
  return { env, downloads };
}

/**
 * Sends a request with a token.
 */
function send(
  env: Env,
  token: string,
  path: string,
  init: { method?: string; headers?: Record<string, string> } = {},
) {
  return fetchApp(
    env,
    new Request(`http://localhost${path}`, {
      ...init,
      headers: { ...headers(token), ...init.headers },
    }),
  );
}

describe('local tarballs', () => {
  it('answers HEAD without counting a download', async () => {
    const token = await seedToken('tarball-head');
    const packageName = `tarball-head-${crypto.randomUUID()}`;
    await put(token, packageName, publishDocument(packageName, '1.0.0'));
    const path = `/${packageName}/-/${packageName}-1.0.0.tgz`;
    const { env, downloads } = countingEnv();
    const head = await send(env, token, path, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    const etag = head.headers.get('ETag') ?? '';
    expect(etag).not.toBe('');
    const unchanged = await send(env, token, path, {
      method: 'HEAD',
      headers: { 'If-None-Match': etag },
    });
    expect(unchanged.status).toBe(304);
    expect(downloads).toHaveLength(0);

    const download = await send(env, token, path);
    expect(download.headers.get('ETag')).toBe(etag);
    expect((await download.arrayBuffer()).byteLength).toBeGreaterThan(0);
    expect(downloads).toHaveLength(1);
  });

  it('varies a private tarball by credentials', async () => {
    const token = await seedToken('tarball-vary');
    const packageName = `tarball-vary-${crypto.randomUUID()}`;
    await put(token, packageName, {
      ...publishDocument(packageName, '1.0.0'),
      access: 'restricted',
    });
    const { env } = countingEnv('false');
    const response = await send(env, token, `/${packageName}/-/${packageName}-1.0.0.tgz`);
    expect(response.status).toBe(200);
    expect(response.headers.get('Vary')).toBe('Authorization');
    await response.body?.cancel();
  });
});

describe('upstream requests', () => {
  beforeEach(async () => {
    await testEnv.DB.prepare(
      'UPDATE npm_passthrough_settings SET enabled = 1, min_release_age_seconds = 0',
    ).run();
    return async () => {
      await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 0').run();
    };
  });

  it.each(['%2e%2e', '%252e%252e', '%2e', '%252e'])(
    'never asks the upstream for the tarball name %s',
    async (tarballName) => {
      const token = await seedToken(`dot-segment-${crypto.randomUUID()}`);
      const paths = new Array<string>();
      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>(async (input, init) => {
          paths.push(new URL(new Request(input, init).url).pathname);
          return Response.json({ name: 'lodash' });
        }),
      );
      const { env } = countingEnv();
      const response = await send(env, token, `/lodash/-/${tarballName}`);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(paths.filter((path) => !path.startsWith('/lodash/-/lodash'))).toEqual([]);
    },
  );

  it.each(['__proto__', 'constructor', 'toString'])(
    'answers 404 for the version %s',
    async (version) => {
      const token = await seedToken(`prototype-${crypto.randomUUID()}`);
      // Held-back releases are resolved from the packument instead of by the upstream.
      await testEnv.DB.prepare(
        'UPDATE npm_passthrough_settings SET min_release_age_seconds = 3600',
      ).run();
      const packageName = `prototype-${crypto.randomUUID()}`;
      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>(async () =>
          Response.json({
            name: packageName,
            'dist-tags': { latest: '1.0.0' },
            versions: { '1.0.0': { name: packageName, version: '1.0.0', dist: {} } },
            time: { '1.0.0': '2021-02-20T00:00:00Z' },
          }),
        ),
      );
      const { env } = countingEnv();
      expect((await send(env, token, `/${packageName}/${version}`)).status).toBe(404);
    },
  );

  it('keeps the publish times in an abbreviated packument', async () => {
    const token = await seedToken(`times-${crypto.randomUUID()}`);
    await testEnv.DB.prepare(
      'UPDATE npm_passthrough_settings SET min_release_age_seconds = 3600',
    ).run();
    const packageName = `times-${crypto.randomUUID()}`;
    const time = { modified: '2021-02-20T00:00:00Z', '1.0.0': '2021-02-20T00:00:00Z' };
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () =>
        Response.json({
          name: packageName,
          'dist-tags': { latest: '1.0.0' },
          versions: {
            '1.0.0': {
              name: packageName,
              version: '1.0.0',
              dist: { tarball: `https://registry.npmjs.org/${packageName}/-/x-1.0.0.tgz` },
            },
          },
          time,
        }),
      ),
    );
    const { env } = countingEnv();
    const response = await send(env, token, `/${packageName}`, {
      headers: { Accept: 'application/vnd.npm.install-v1+json' },
    });
    expect(response.headers.get('Content-Type')).toContain('application/vnd.npm.install-v1+json');
    await expect(response.json()).resolves.toMatchObject({ time });
  });
});

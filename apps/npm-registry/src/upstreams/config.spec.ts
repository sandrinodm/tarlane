import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { UpstreamRegistry } from './config.ts';

import { testEnv } from '../test/env.ts';
import { runRegistry } from '../test/run.ts';
import { getNpmPassthroughConfig, upstreamsForPackage } from './config.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await resetPassthroughConfig();
});

describe('npm passthrough config', () => {
  it('loads disabled passthrough with npmjs configured by default', async () => {
    await expect(runRegistry(testEnv, getNpmPassthroughConfig)).resolves.toEqual({
      enabled: false,
      minReleaseAgeSeconds: 0,
      dedicatedScopes: new Set(),
      upstreams: [
        {
          id: 'npmjs',
          name: 'npmjs',
          url: 'https://registry.npmjs.org/',
          requestTimeoutMs: 10_000,
          onError: 'stop',
          scopes: [],
        },
      ],
    });
  });

  it('returns enabled upstream registries in database order when passthrough is enabled', async () => {
    await testEnv.DB.prepare(
      'UPDATE npm_passthrough_settings SET enabled = 1, min_release_age_seconds = 604800 WHERE id = ?',
    )
      .bind('default')
      .run();
    await testEnv.DB.prepare(
      `
        INSERT INTO npm_upstream_registries (id, name, url, enabled, sort_order, request_timeout_ms, on_error)
        VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)
      `,
    )
      .bind(
        'third',
        'Third',
        'https://third.example.test/',
        1,
        300,
        15_000,
        'continue',
        'first',
        'First',
        'https://first.example.test/',
        1,
        10,
        2000,
        'stop',
      )
      .run();

    const config = await runRegistry(testEnv, getNpmPassthroughConfig);
    expect(config.enabled).toBe(true);
    expect(config.minReleaseAgeSeconds).toBe(604_800);
    expect(config.upstreams.map((entry) => entry.id)).toEqual(['first', 'npmjs', 'third']);
  });
});

async function resetPassthroughConfig() {
  await testEnv.DB.prepare(
    'UPDATE npm_passthrough_settings SET enabled = 0, min_release_age_seconds = 0 WHERE id = ?',
  )
    .bind('default')
    .run();
  await testEnv.DB.prepare('DELETE FROM npm_upstream_registries WHERE id <> ?').bind('npmjs').run();
  await testEnv.DB.prepare(
    `
      UPDATE npm_upstream_registries
      SET name = ?, url = ?, enabled = 1, sort_order = 100, request_timeout_ms = 10000, on_error = ?
      WHERE id = ?
    `,
  )
    .bind('npmjs', 'https://registry.npmjs.org/', 'stop', 'npmjs')
    .run();
}

/**
 * Builds an upstream fixture.
 */
function upstream(id: string, scopes: Array<string> = []): UpstreamRegistry {
  return {
    id,
    name: id,
    url: `https://${id}.example/`,
    requestTimeoutMs: 1000,
    onError: 'stop',
    scopes,
  };
}

describe('upstreamsForPackage', () => {
  const upstreams = [upstream('npmjs'), upstream('acme', ['@acme']), upstream('mirror')];

  it('routes a scope to the upstreams that list it', () => {
    expect(upstreamsForPackage(upstreams, '@acme/widget').map((item) => item.id)).toEqual(['acme']);
  });

  it('uses unrestricted upstreams for other scopes and unscoped packages', () => {
    expect(upstreamsForPackage(upstreams, '@other/widget').map((item) => item.id)).toEqual([
      'npmjs',
      'mirror',
    ]);
    expect(upstreamsForPackage(upstreams, 'left-pad').map((item) => item.id)).toEqual([
      'npmjs',
      'mirror',
    ]);
  });
});

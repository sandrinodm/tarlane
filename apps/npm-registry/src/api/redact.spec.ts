import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { Env } from '../env.ts';

import { testEnv } from '../test/env.ts';
import { fetchApi } from '../test/fetch-api.ts';
import { redactPath, routeTemplate } from './redact.ts';

const required: Env = { ...testEnv, REGISTRY_REQUIRE_AUTH: 'true' };

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe('credential redaction in request paths', () => {
  const secret = 'npm_SECRETvalue1234567890abcdef';

  it('redacts the token segment of the revocation path', () => {
    expect(redactPath(`/-/npm/v1/tokens/token/${secret}`)).toBe('/-/npm/v1/tokens/token/:token');
    expect(redactPath('/left-pad')).toBe('/left-pad');
    expect(redactPath(`/%2D/npm/v1/tokens/token/${secret}`)).toBe('/-/npm/v1/tokens/token/:token');
    expect(redactPath(`/-/npm/v1/tokens/%74oken/${secret}`)).toBe('/-/npm/v1/tokens/token/:token');
    expect(redactPath(`/-/NPM/v1/tokens/token/${secret}/extra%zz`)).toBe(
      '/-/npm/v1/tokens/token/:token',
    );
    expect(redactPath('/-/npm/v1/tokens')).toBe('/-/npm/v1/tokens');
    expect(redactPath('/%E4%B8%AD%zz')).toBe('/%E4%B8%AD%zz');
    expect(redactPath('/-/npm/v1/tokens/token')).toBe('/-/npm/v1/tokens/token');
  });

  it.each([
    ['a repeated leading slash', `//-/npm/v1/tokens/token/${secret}`],
    ['a repeated slash before the token', `/-/npm/v1/tokens/token//${secret}`],
    ['a dot segment', `/-/npm/./v1/tokens/token/${secret}`],
    ['an escaped slash', `/-/npm/v1/tokens%2Ftoken%2f${secret}`],
    ['a double escape', `/%252D/npm/v1/tokens/%2574oken/${secret}`],
    ['a malformed escape after the token', `/%2D/npm/v1/tokens/token/${secret}%`],
  ])('redacts a path with %s', (_label, path) => {
    expect(redactPath(path)).toBe('/-/npm/v1/tokens/token/:token');
  });

  it.each([
    [`/%2D/npm/v1/tokens/token/${secret}`],
    [`/-/npm/v1/tokens/%74oken/${secret}`],
    [`//-/npm/v1/tokens/token/${secret}`],
  ])(
    'never logs the token secret of an unauthenticated revocation request sent as %s',
    async (path) => {
      const sinks = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
        vi.spyOn(console, method).mockImplementation(() => undefined),
      );
      try {
        const response = await fetchApi(
          required,
          new Request(`http://localhost${path}`, { method: 'DELETE' }),
          undefined,
        );
        expect(response.status).toBe(401);

        const logged = sinks
          .flatMap((sink) => sink.mock.calls.map((call) => JSON.stringify(call)))
          .join('\n');
        expect(logged).toContain('registry.auth.failure');
        expect(logged).not.toContain(secret);
        expect(logged).toContain('/-/npm/v1/tokens/token/:token');
      } finally {
        for (const sink of sinks) {
          sink.mockRestore();
        }
      }
    },
  );

  it('never logs the token secret of an unauthenticated revocation request', async () => {
    const sinks = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    try {
      const response = await fetchApi(
        required,
        new Request(`http://localhost/-/npm/v1/tokens/token/${secret}?x=1`, { method: 'DELETE' }),
        undefined,
      );
      expect(response.status).toBe(401);

      const logged = sinks
        .flatMap((sink) => sink.mock.calls.map((call) => JSON.stringify(call)))
        .join('\n');
      expect(logged).toContain('registry.auth.failure');
      expect(logged).not.toContain(secret);
      expect(logged).toContain('/-/npm/v1/tokens/token/:token');
    } finally {
      for (const sink of sinks) {
        sink.mockRestore();
      }
    }
  });
});

describe('routeTemplate', () => {
  it.each([
    ['/-/npm/v1/tokens/token/abc', '/-/npm/v1/tokens/token/:token'],
    ['/-/npm/v1/tokens', '/-/npm/v1/tokens'],
    ['/-/npm/v1/hooks/hook/123', '/-/npm/v1/hooks/hook/:id'],
    ['/-/npm/v1/hooks/hook', '/-/npm/v1/hooks/hook'],
    ['/-/whoami', '/-/whoami'],
    ['/-/unknown-credential', '/*'],
    ['/-/package/example/access/unexpected-credential', '/*'],
    ['/-/stage/opaque-id/private-action', '/*'],
    ['/downloads/unknown-credential/last-week', '/*'],
    ['/-/npm/v1/tokens/token/abc/extra', '/*'],
    ['/-/package/@a%2Fb/access', '/-/package/:escapedPackageName/access'],
    ['/-/package/@a%2Fb/dist-tags/latest', '/-/package/:escapedPackageName/dist-tags/:param'],
    ['/-/stage/abc/approve', '/-/stage/:stageId/approve'],
    ['/downloads/point/last-week/left-pad', '/downloads/point/:period/*'],
    ['/left-pad', '/:escapedPackageName'],
    ['/left-pad/-/left-pad-1.0.0.tgz', '/:escapedPackageName/*'],
    ['/left-pad/1.0.0/files/a/b.txt', '/:escapedPackageName/:versionOrTag/files/*'],
    ['/_changes', '/_changes'],
  ])('maps %s to %s', (path, template) => {
    expect(routeTemplate(path)).toBe(template);
  });
});

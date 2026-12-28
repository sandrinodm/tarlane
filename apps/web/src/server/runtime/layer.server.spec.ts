import { it as effectIt } from '@effect/vitest';
import { Hashing, Ids } from '@tarlane/crypto';
import { Database } from '@tarlane/db/d1';
import { PublicFetch } from '@tarlane/net/effect';
import { ObjectStorage } from '@tarlane/storage';
import { Context, Effect, Layer } from 'effect';
import { describe, expect, it, vi } from 'vite-plus/test';

import type { Env } from '../env.server.ts';

import { createRegistryManagementFixture } from '../../test/test-utils.ts';
import { IssuerHttp } from '../auth/issuer-http.server.ts';
import { Session } from '../auth/session.server.ts';
import { AuditLogs } from '../services/audit-logs.service.ts';
import { Sessions } from '../services/sessions.service.ts';
import { WebConfig } from './config.server.ts';
import { CurrentUser } from './current-user.server.ts';
import { Cookies, CurrentRequest, ResponseHeaders } from './request.server.ts';

const envMock = vi.hoisted(() => ({ getEnv: vi.fn<() => Env>() }));

vi.mock('../env.server.ts', () => envMock);

const { makeWebLayer, webRuntime } = await import('./layer.server.ts');
const { testEnv, testServices } = await import('@/test/runtime.ts');

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }

  return 'url' in input ? input.url : input.href;
}

describe('web layer', () => {
  effectIt.effect('builds every service without a request, cookies or I/O', () =>
    Effect.gen(function* () {
      const context = yield* Effect.context();
      expect(Context.getOption(context, Database)._tag).toBe('Some');
      expect(Context.getOption(context, ObjectStorage)._tag).toBe('Some');
      expect(Context.getOption(context, Hashing)._tag).toBe('Some');
      expect(Context.getOption(context, Ids)._tag).toBe('Some');
      expect(Context.getOption(context, WebConfig)._tag).toBe('Some');
      expect(Context.getOption(context, CurrentRequest)._tag).toBe('Some');
      expect(Context.getOption(context, Cookies)._tag).toBe('Some');
      expect(Context.getOption(context, ResponseHeaders)._tag).toBe('Some');
      expect(Context.getOption(context, Session)._tag).toBe('Some');
      expect(Context.getOption(context, Sessions)._tag).toBe('Some');
      expect(Context.getOption(context, CurrentUser)._tag).toBe('Some');
      expect(Context.getOption(context, AuditLogs)._tag).toBe('Some');
    }).pipe(Effect.provide(makeWebLayer(testEnv))),
  );

  it('does not read the environment until the runtime is first used', async () => {
    expect(envMock.getEnv).not.toHaveBeenCalled();

    envMock.getEnv.mockReturnValue(testEnv);
    const first = webRuntime();
    const second = webRuntime();
    expect(first).toBe(second);
    expect(envMock.getEnv).toHaveBeenCalledTimes(1);
    await first.dispose();
  });

  it('is a Layer value so tests and the runtime share one construction path', () => {
    expect(Layer.isLayer(makeWebLayer(testEnv))).toBe(true);
  });
});

describe('trusted issuer hosts', () => {
  /**
   * Okta, Auth0 and the Okta Universal Logout org issuer on three different hosts.
   */
  const issuerEnv = {
    ...testEnv,
    OKTA_ISSUER: 'https://id.example.com/oauth2/default',
    OKTA_CLIENT_ID: 'okta-client',
    OKTA_CLIENT_SECRET: 'okta-secret',
    AUTH0_ISSUER: 'tenant.auth0.example.net',
    AUTH0_CLIENT_ID: 'auth0-client',
    AUTH0_CLIENT_SECRET: 'auth0-secret',
    OKTA_UNIVERSAL_LOGOUT_ENABLED: 'true',
    OKTA_UNIVERSAL_LOGOUT_ISSUER: 'https://example.okta.com',
  };
  const wirings = [
    ['the runtime layer', makeWebLayer],
    [
      'the test layer',
      (env: typeof issuerEnv) => {
        const fixture = createRegistryManagementFixture();
        const layer = testServices({ db: fixture.db, env });
        fixture.close();
        return layer;
      },
    ],
  ] as const;

  /**
   * Requests `url` through the issuer transport of a wiring and reports whether it reached the
   * transport.
   */
  const reaches = Effect.fnUntraced(function* (
    wiring: (typeof wirings)[number][1],
    env: typeof issuerEnv,
    url: string,
  ) {
    const seen: Array<string> = [];
    const exit = yield* IssuerHttp.use((http) => http.request(url)).pipe(
      Effect.provide(wiring(env) as Layer.Layer<IssuerHttp>),
      Effect.provideService(PublicFetch, (input) => {
        seen.push(requestUrl(input));
        return Promise.resolve(new Response('{}'));
      }),
      Effect.exit,
    );
    return { ok: exit._tag === 'Success', reached: seen.length === 1 };
  });

  for (const [name, wiring] of wirings) {
    effectIt.effect(`${name} reaches every configured issuer host and refuses others`, () =>
      Effect.gen(function* () {
        expect(
          yield* reaches(wiring, issuerEnv, 'https://id.example.com/oauth2/default/v1/keys'),
        ).toEqual({ ok: true, reached: true });
        expect(
          yield* reaches(
            wiring,
            issuerEnv,
            'https://tenant.auth0.example.net/.well-known/jwks.json',
          ),
        ).toEqual({ ok: true, reached: true });
        expect(
          yield* reaches(wiring, issuerEnv, 'https://example.okta.com/oauth2/v1/keys'),
        ).toEqual({ ok: true, reached: true });
        expect(yield* reaches(wiring, issuerEnv, 'https://unconfigured.example.org/keys')).toEqual({
          ok: false,
          reached: false,
        });

        const withoutOverride = { ...issuerEnv, OKTA_UNIVERSAL_LOGOUT_ISSUER: '' };
        expect(
          yield* reaches(wiring, withoutOverride, 'https://example.okta.com/oauth2/v1/keys'),
        ).toEqual({ ok: false, reached: false });
        expect(
          yield* reaches(wiring, withoutOverride, 'https://id.example.com/oauth2/default/v1/keys'),
        ).toEqual({ ok: true, reached: true });
      }),
    );
  }
});

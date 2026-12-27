import { expect, it } from '@effect/vitest';
import * as Output from 'alchemy/Output';
import { Config, ConfigProvider, Effect, Layer, Logger, Redacted } from 'effect';

import { deploySettings } from '../config/settings.ts';
import { dockerBindings, npmBindings, webBindings } from './bindings.ts';
import { checkedBindings, secretGrants } from './grants.ts';

it.effect('binds the npm audience only for a configured hostname', () =>
  Effect.gen(function* () {
    const settings = yield* deploySettings.pipe(
      Effect.provide(
        Layer.mergeAll(ConfigProvider.layer(ConfigProvider.fromUnknown({})), Logger.layer([])),
      ),
    );
    expect(npmBindings(settings, 'counts')).not.toHaveProperty('OIDC_AUDIENCE');
    const custom = npmBindings({ ...settings, npmDomain: 'npm.example.com' }, 'counts');
    expect(custom.OIDC_AUDIENCE).toBe('npm:npm.example.com');
  }),
);

it.effect('resolves precisely the grants for each Worker using only synthetic inputs', () =>
  Effect.gen(function* () {
    const keys = [...new Set([...secretGrants.npm, ...secretGrants.web])];
    const values = {
      ...Object.fromEntries(keys.map((key) => [key, 'test-' + key])),
      GITHUB_CLIENT_ID: 'gh',
      GOOGLE_CLIENT_ID: 'g',
      OKTA_CLIENT_ID: 'o',
      OKTA_ISSUER: 'tenant.okta.com',
      AUTH0_CLIENT_ID: 'a',
      AUTH0_ISSUER: 'tenant.auth0.com',
      CLOUDFLARE_ACCOUNT_ID: 'account',
    };
    const layer = Layer.mergeAll(
      ConfigProvider.layer(ConfigProvider.fromUnknown(values)),
      Logger.layer([]),
    );
    const settings = yield* deploySettings.pipe(Effect.provide(layer));
    const env = {
      npm: checkedBindings('npm', {
        ...npmBindings(settings, 'counts'),
        OIDC_REPLAY_HASH_SECRET: Output.literal(Redacted.make('generated')),
      }),
      web: checkedBindings('web', {
        ...webBindings(settings, 'counts'),
        SESSION_SECRET: Output.literal(Redacted.make('generated')),
      }),
      docker: checkedBindings('docker', dockerBindings(settings)),
    };
    for (const worker of ['npm', 'docker', 'web'] as const) {
      const configs = Object.entries<unknown>(env[worker]).filter(([, value]) =>
        Config.isConfig(value),
      );
      const resolved = yield* Effect.forEach(
        configs,
        ([, value]) => (Config.isConfig(value) ? value : Effect.die('not a config')),
        { concurrency: 1 },
      ).pipe(Effect.provide(layer));
      const names = configs.map(([name]) => name);
      expect(new Set(names)).toEqual(new Set(secretGrants[worker]));
      expect(resolved.map((value) => Redacted.isRedacted(value) && Redacted.value(value))).toEqual(
        names.map((name) => 'test-' + name),
      );
    }
  }),
);

it('rejects credentials granted to the wrong service and plain-text secrets', () => {
  expect(() =>
    checkedBindings('docker', { SESSION_SECRET: Output.literal(Redacted.make('generated')) }),
  ).toThrow('SESSION_SECRET');
  expect(() =>
    checkedBindings('web', {
      SESSION_SECRET: Output.literal(Redacted.make('generated')),
      NPM_SIGNING_PRIVATE_KEY: Config.Redacted('NPM_SIGNING_PRIVATE_KEY'),
    }),
  ).toThrow('NPM_SIGNING_PRIVATE_KEY');
  expect(() =>
    checkedBindings('npm', {
      OIDC_REPLAY_HASH_SECRET: Output.literal(Redacted.make('generated')),
      ANALYTICS_API_TOKEN: 'plaintext',
    }),
  ).toThrow('ANALYTICS_API_TOKEN');
  expect(() => checkedBindings('web', { SESSION_SECRET: {} })).toThrow('SESSION_SECRET');
  expect(() => checkedBindings('web', {})).toThrow('SESSION_SECRET');
});

import { describe, expect, it } from '@effect/vitest';
import { ConfigProvider, Effect, Layer } from 'effect';

import { defaultOidcAudience, RegistryConfig } from './config.ts';

describe('RegistryConfig defaults', () => {
  it.effect('defaults the publish limit to 50 MiB, below the JSON body limit', () =>
    Effect.gen(function* () {
      const config = yield* RegistryConfig.useSync((value) => value).pipe(
        Effect.provide(
          RegistryConfig.layer.pipe(
            Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
          ),
        ),
      );
      expect(config.maxPublishBytes).toBe(50 * 1024 * 1024);
      expect(config.maxJsonBodyBytes).toBe(70 * 1024 * 1024);
    }),
  );
});

describe('defaultOidcAudience', () => {
  it('uses the hostname without the port, like npm does', () => {
    expect(defaultOidcAudience('https://registry.example:8443')).toBe('npm:registry.example');
  });

  it('lowercases the hostname and ignores the path', () => {
    expect(defaultOidcAudience('https://Registry.Example.com/')).toBe('npm:registry.example.com');
  });

  it('keeps the brackets of an IPv6 hostname', () => {
    expect(defaultOidcAudience('http://[::1]:8787')).toBe('npm:[::1]');
  });

  it('returns an empty audience for an invalid URL', () => {
    expect(defaultOidcAudience('not a url')).toBe('');
  });
});

import { describe, expect, it } from '@effect/vitest';
import { ConfigProvider, Effect, Exit, Layer } from 'effect';

import { DockerConfig } from './config.ts';

/**
 * Loads Docker settings from a plain vars object and returns how loading ended.
 */
function loadSettings(vars: Record<string, string>) {
  return Effect.exit(
    DockerConfig.useSync((config) => config).pipe(
      Effect.provide(
        DockerConfig.layer.pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(vars))),
        ),
      ),
    ),
  );
}

describe('DockerConfig', () => {
  it.effect('defaults the public URL and derives the service from it', () =>
    Effect.gen(function* () {
      const exit = yield* loadSettings({});
      expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
        publicUrl: 'http://localhost',
        service: 'localhost',
      });
    }),
  );

  it.effect('normalizes a configured public URL', () =>
    Effect.gen(function* () {
      const exit = yield* loadSettings({
        DOCKER_REGISTRY_PUBLIC_URL: 'https://Registry.example.test/',
      });
      expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
        publicUrl: 'https://registry.example.test',
        service: 'registry.example.test',
      });
    }),
  );

  it.effect('reports a malformed public URL as a config error naming the var', () =>
    Effect.gen(function* () {
      const exit = yield* loadSettings({ DOCKER_REGISTRY_PUBLIC_URL: 'not a url' });
      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(Exit.isFailure(exit) ? exit.cause : '')).toContain(
        'DOCKER_REGISTRY_PUBLIC_URL',
      );
      expect(String(Exit.isFailure(exit) ? exit.cause : '')).not.toContain('TypeError');
    }),
  );
});

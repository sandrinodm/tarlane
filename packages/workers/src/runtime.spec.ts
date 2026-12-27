import { describe, expect, it } from '@effect/vitest';
import { Config, ConfigProvider, Context, Effect, Layer } from 'effect';

import { makeEnvRuntimeCache } from './runtime.ts';

class Region extends Context.Service<Region, string>()('@tarlane/workers/test/Region') {
  /**
   * One shared layer value, like the config layers of the registries. A memo map shared between
   * runtimes would build it only once.
   */
  static readonly layer = Layer.effect(Region, Config.String('REGION'));
}

type Env = { readonly REGION: string };

describe('makeEnvRuntimeCache', () => {
  it.effect('builds one runtime per env object and reads the config of each', () =>
    Effect.gen(function* () {
      const built: Array<Env> = [];
      const runtimeFor = makeEnvRuntimeCache((env: Env) => {
        built.push(env);
        return Region.layer.pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
          Layer.orDie,
        );
      });
      const first: Env = { REGION: 'eu' };
      const second: Env = { REGION: 'us' };
      const region = (env: Env) => Effect.promise(() => runtimeFor(env).runPromise(Region));

      expect(runtimeFor(first)).toBe(runtimeFor(first));
      expect(runtimeFor(second)).not.toBe(runtimeFor(first));
      expect(yield* region(first)).toBe('eu');
      expect(yield* region(second)).toBe('us');
      expect(built).toEqual([first, second]);
    }),
  );
});

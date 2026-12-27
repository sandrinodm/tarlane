import * as Alchemist from 'alchemy/Alchemist';
import { SuppressMissingProviderConfig } from 'alchemy/Auth/Profile';
import { AuthProvidersLive } from 'alchemy/Auth/Registry';
import * as Interaction from 'alchemy/Interaction';
import { ConfigProvider, Effect, FileSystem, Layer, Logger } from 'effect';
import { MinimumLogLevel } from 'effect/References';

import type { CloudflareProviderEnv } from './auth.ts';

import { toProviderEnvRecord } from './auth.ts';

/**
 * Hides a `.env` file in the caller's working directory from Alchemy, which would otherwise read it
 * before planning and fail when it isn't a readable file.
 */
const hideWorkingDirectoryEnv = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return {
      ...fs,
      exists: (path: string) => (path === '.env' ? Effect.succeed(false) : fs.exists(path)),
    };
  }),
);

/**
 * Config layer with only the pinned Cloudflare provider environment (`CI='true'`, verified account,
 * resolved credential) and the private Alchemy directory.
 */
export function makePinnedConfigLayer(providerEnv: CloudflareProviderEnv, alchemyDir: string) {
  return ConfigProvider.layer(
    ConfigProvider.fromEnv({
      env: { ...toProviderEnvRecord(providerEnv), ALCHEMY_DIR: alchemyDir },
    }),
  );
}

/**
 * Builds an isolated, log-silent Alchemist runtime layer over the pinned config. It reads and
 * writes nothing in the caller's working directory.
 */
export function makeIsolatedAlchemistLayer(providerEnv: CloudflareProviderEnv, alchemyDir: string) {
  const pinnedConfig = makePinnedConfigLayer(providerEnv, alchemyDir);
  return Layer.mergeAll(
    hideWorkingDirectoryEnv.pipe(
      Layer.provideMerge(Alchemist.layer().pipe(Layer.provide(pinnedConfig))),
    ),
    AuthProvidersLive,
    Interaction.layerNonInteractive({ json: true }),
    Logger.layer([]),
    Layer.succeed(MinimumLogLevel, 'None'),
    Layer.succeed(SuppressMissingProviderConfig, true),
    pinnedConfig,
  );
}

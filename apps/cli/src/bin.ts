import { NodeHttpClient, NodeRuntime, NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';

import { runTarlaneCli } from './cli.ts';
import { CloudflareAuth } from './services/auth.ts';
import { CloudflareOps } from './services/cloudflare-ops.ts';
import { OperatorConsole } from './services/console.ts';
import { DeploymentEngine } from './services/engine.ts';
import { LocalFileStore } from './services/local-files.ts';
import { HealthProber } from './services/prober.ts';
import { ReleaseLoader } from './services/release.ts';

/**
 * Live platform and operator service layer for the `@tarlane/cli` binary.
 */
const liveLayer = Layer.mergeAll(
  ReleaseLoader.layerLive(),
  LocalFileStore.layerLive,
  CloudflareAuth.layerLive,
  CloudflareOps.layerLive,
  DeploymentEngine.layerLive,
  HealthProber.layerLive,
).pipe(
  Layer.provideMerge(OperatorConsole.layerLive),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerFetch)),
);

/**
 * Single `NodeRuntime.runMain` entry point for the `tarlane` executable.
 */
NodeRuntime.runMain(runTarlaneCli(process.argv.slice(2)).pipe(Effect.provide(liveLayer)), {
  disableErrorReporting: true,
});

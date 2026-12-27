import type { HttpClient } from 'effect/http';

import { Hashing, Ids } from '@tarlane/crypto';
import { Database } from '@tarlane/db/d1';
import { workerLogger } from '@tarlane/logger';
import { layerHttpClient } from '@tarlane/net/client';
import { PublicDns } from '@tarlane/net/effect';
import { ObjectStorage } from '@tarlane/storage';
import { makeEnvRuntimeCache } from '@tarlane/workers';
import { ConfigProvider, Layer, Predicate } from 'effect';
import { HttpMiddleware } from 'effect/http';

import type { Env } from '../env.ts';

import { DownloadEvents } from '../downloads/events.ts';
import { OidcKeys } from '../oidc/jwt.ts';
import { Search } from '../packages/search/index.ts';
import { SigningKeys } from '../packages/signing.ts';
import { UpstreamHttp } from '../upstreams/http.ts';
import { RegistryConfig } from './config.ts';

/**
 * Services every registry effect can depend on.
 */
export type RegistryServices =
  | Database
  | ObjectStorage
  | Hashing
  | Ids
  | HttpClient.HttpClient
  | RegistryConfig
  | UpstreamHttp
  | DownloadEvents
  | SigningKeys
  | OidcKeys
  | Search;

/**
 * Builds the registry service layer from Worker bindings.
 *
 * Bindings become typed services and string vars are read through a ConfigProvider backed by the
 * env object, so no code reads `env` directly.
 */
export function makeRegistryLayer(env: Env): Layer.Layer<RegistryServices> {
  // A Worker deployed without its storage answers every request with a logged 500.
  if (!Predicate.isObject(env.DB) || !Predicate.isObject(env.BUCKET)) {
    throw new Error('The DB and BUCKET bindings are required.');
  }

  const infrastructure = Layer.mergeAll(
    // Automatic server spans include raw URLs. Keep the explicit registry spans instead.
    Layer.succeed(HttpMiddleware.TracerDisabledWhen, () => true),
    Database.layer(env.DB),
    ObjectStorage.layer(env.BUCKET),
    Hashing.layer,
    Ids.layer,
    layerHttpClient,
    RegistryConfig.layer,
    UpstreamHttp.layer.pipe(Layer.provide(PublicDns.layerDoh)),
    DownloadEvents.layer(env.DOWNLOADS),
  );
  // Services built on top of the infrastructure stay available next to it.
  return Layer.mergeAll(SigningKeys.layer, OidcKeys.layer, Search.layer).pipe(
    Layer.provideMerge(infrastructure),
    Layer.provideMerge(workerLogger('@tarlane/npm-registry', env.LOG_LEVEL)),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
  );
}

/**
 * Returns the runtime for a Worker env, building it on first use.
 */
export const registryRuntime = makeEnvRuntimeCache(makeRegistryLayer);

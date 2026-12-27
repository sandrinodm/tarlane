import type { BackgroundWork } from '@tarlane/workers';
import type { HttpServerRequest } from 'effect/http';

import { Hashing, Ids } from '@tarlane/crypto';
import { Database } from '@tarlane/db/d1';
import { workerLogger } from '@tarlane/logger';
import { ObjectStorage } from '@tarlane/storage';
import { makeEnvRuntimeCache } from '@tarlane/workers';
import { ConfigProvider, Layer } from 'effect';
import { HttpMiddleware } from 'effect/http';

import type { RequestAuth } from '../auth/request-auth.ts';
import type { Env } from '../env.ts';

import { ManifestStore } from '../storage/manifests/index.ts';
import { BlobStore } from '../storage/objects/blobs.ts';
import { UploadSessions } from '../storage/uploads/index.ts';
import { DockerConfig } from './config.ts';

/**
 * Services every Docker registry effect can depend on.
 */
export type DockerServices =
  | Database
  | ObjectStorage
  | Hashing
  | Ids
  | DockerConfig
  | BlobStore
  | UploadSessions
  | ManifestStore;

/**
 * Services available to route effects, which also see the incoming request, background work and the
 * request's authentication.
 */
export type RouteServices =
  | DockerServices
  | HttpServerRequest.HttpServerRequest
  | BackgroundWork
  | RequestAuth;

/**
 * Builds the Docker registry service layer from Worker bindings.
 *
 * Bindings become typed services and string vars are read through a ConfigProvider backed by the
 * env object. Building the layer does no I/O and forks nothing, so it is safe to build lazily
 * inside a request.
 */
export function makeDockerLayer(env: Env): Layer.Layer<DockerServices> {
  const infrastructure = Layer.mergeAll(
    // Automatic server spans include raw URLs. Keep the explicit registry spans instead.
    Layer.succeed(HttpMiddleware.TracerDisabledWhen, () => true),
    Database.layer(env.DB),
    ObjectStorage.layer(env.BUCKET),
    Hashing.layer,
    Ids.layer,
    DockerConfig.layer,
  );
  // The stores are built on top of the infrastructure services, which stay
  // available to route effects as well.
  return Layer.mergeAll(BlobStore.layer, UploadSessions.layer, ManifestStore.layer).pipe(
    Layer.provideMerge(infrastructure),
    Layer.provideMerge(workerLogger('@tarlane/docker-registry', env.LOG_LEVEL)),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
  );
}

/**
 * Returns the runtime for a Worker env, building it on first use.
 */
export const dockerRuntime = makeEnvRuntimeCache(makeDockerLayer);

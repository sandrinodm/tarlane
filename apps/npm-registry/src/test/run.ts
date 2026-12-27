import { Effect, Layer } from 'effect';

import type { Env } from '../env.ts';
import type { RegistryServices } from '../runtime/layer.ts';

import { makeRegistryLayer, registryRuntime } from '../runtime/layer.ts';

/**
 * The registry services built from Worker test bindings, for `@effect/vitest` tests:
 * `Effect.provide(registryTestLayer(env))`.
 *
 * The layer is fresh for each provide, so a test never shares service state with another env or
 * another test, and it builds no I/O.
 */
export function registryTestLayer(env: Env): Layer.Layer<RegistryServices> {
  return Layer.fresh(makeRegistryLayer(env));
}

/**
 * Runs a registry effect against Worker test bindings and resolves its value.
 */
export function runRegistry<A, E>(
  env: Env,
  effect: Effect.Effect<A, E, RegistryServices>,
): Promise<A> {
  return registryRuntime(env).runPromise(effect);
}

/**
 * Runs a registry effect that is expected to fail and resolves its typed error.
 */
export function runRegistryFailure<A, E>(
  env: Env,
  effect: Effect.Effect<A, E, RegistryServices>,
): Promise<E> {
  return registryRuntime(env).runPromise(Effect.flip(effect));
}

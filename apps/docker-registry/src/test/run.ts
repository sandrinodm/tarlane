import { Effect } from 'effect';

import type { Env } from '../env.ts';
import type { DockerServices } from '../runtime/layer.ts';

import { dockerRuntime } from '../runtime/layer.ts';

/**
 * Runs a Docker registry effect against Worker test bindings and resolves its value.
 */
export function runDocker<A, E>(env: Env, effect: Effect.Effect<A, E, DockerServices>): Promise<A> {
  return dockerRuntime(env).runPromise(effect);
}

/**
 * Runs a Docker registry effect that is expected to fail and resolves its typed error.
 */
export function runDockerFailure<A, E>(
  env: Env,
  effect: Effect.Effect<A, E, DockerServices>,
): Promise<E> {
  return dockerRuntime(env).runPromise(Effect.flip(effect));
}

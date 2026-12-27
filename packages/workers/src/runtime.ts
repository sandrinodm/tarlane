import type { Layer, ManagedRuntime } from 'effect';

import { make as makeManagedRuntime } from 'effect/ManagedRuntime';

/**
 * Returns a lookup that builds one ManagedRuntime per Worker env object.
 *
 * Workers hand the same env object to every request in an isolate, so the runtime and its layers
 * are built once and reused. Tests that pass modified env objects get their own runtime, and the
 * WeakMap lets unused ones go.
 *
 * Runtimes deliberately do not share a memo map: static layers such as config readers must be
 * rebuilt for each env rather than reused across them.
 */
export function makeEnvRuntimeCache<Env extends object, R>(
  makeLayer: (env: Env) => Layer.Layer<R>,
): (env: Env) => ManagedRuntime.ManagedRuntime<R, never> {
  const runtimes = new WeakMap<Env, ManagedRuntime.ManagedRuntime<R, never>>();

  return (env) => {
    const existing = runtimes.get(env);
    if (existing !== undefined) {
      return existing;
    }

    const runtime = makeManagedRuntime(makeLayer(env));
    runtimes.set(env, runtime);
    return runtime;
  };
}

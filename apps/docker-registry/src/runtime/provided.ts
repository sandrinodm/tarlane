import type { Effect } from 'effect';

/**
 * Strips the requirements from an effect function's type: what a service method looks like once its
 * layer has captured the services it needs.
 */
export type Provided<F> = F extends (
  ...args: infer Args
) => Effect.Effect<infer A, infer E, infer _R>
  ? (...args: Args) => Effect.Effect<A, E>
  : never;

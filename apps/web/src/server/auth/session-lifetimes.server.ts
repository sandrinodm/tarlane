import {
  DEFAULT_SESSION_IDLE_LIFETIME_SECONDS,
  DEFAULT_SESSION_ABSOLUTE_LIFETIME_SECONDS,
} from '@tarlane/workers/defaults';

import type { Env } from '../env.server.ts';

/**
 * Returns the configured absolute dashboard session lifetime in seconds.
 */
export function sessionAbsoluteLifetimeSeconds(env: Env): number {
  return parseSessionLifetimeSeconds(
    env.SESSION_ABSOLUTE_LIFETIME_SECONDS,
    DEFAULT_SESSION_ABSOLUTE_LIFETIME_SECONDS,
  );
}

/**
 * Returns the configured idle dashboard session lifetime in seconds.
 */
export function sessionIdleLifetimeSeconds(env: Env): number {
  return parseSessionLifetimeSeconds(
    env.SESSION_IDLE_LIFETIME_SECONDS,
    DEFAULT_SESSION_IDLE_LIFETIME_SECONDS,
  );
}

/**
 * Parses a positive session lifetime in seconds. Returns the caller-provided fallback (one hour for
 * both lifetimes) when the value is unset or is not a positive integer.
 */
function parseSessionLifetimeSeconds(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }

  const lifetimeSeconds = Number.parseInt(value, 10);
  return Number.isInteger(lifetimeSeconds) && lifetimeSeconds > 0 ? lifetimeSeconds : fallback;
}

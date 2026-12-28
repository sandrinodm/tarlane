import { testEnv } from '@/test/runtime.ts';
import { describe, expect, it } from 'vite-plus/test';

import type { Env } from '../env.server.ts';

import {
  sessionAbsoluteLifetimeSeconds,
  sessionIdleLifetimeSeconds,
} from './session-lifetimes.server.ts';

/**
 * Builds a complete `Env` from {@link testEnv} with the given overrides.
 */
function makeEnv(overrides: Partial<Env> = {}): Env {
  return { ...testEnv, ...overrides };
}

describe('dashboard session lifetimes', () => {
  it('uses configured idle and absolute lifetimes when present', () => {
    const env = makeEnv({
      SESSION_IDLE_LIFETIME_SECONDS: '900',
      SESSION_ABSOLUTE_LIFETIME_SECONDS: '3600',
    });
    expect(sessionIdleLifetimeSeconds(env)).toBe(900);
    expect(sessionAbsoluteLifetimeSeconds(env)).toBe(3600);
  });

  it('defaults missing lifetimes to one hour idle and one hour absolute', () => {
    const env = makeEnv({
      SESSION_IDLE_LIFETIME_SECONDS: '',
      SESSION_ABSOLUTE_LIFETIME_SECONDS: '',
    });
    expect(sessionIdleLifetimeSeconds(env)).toBe(3600);
    expect(sessionAbsoluteLifetimeSeconds(env)).toBe(3600);
  });

  it('defaults invalid lifetimes to one hour idle and one hour absolute', () => {
    const env = makeEnv({
      SESSION_IDLE_LIFETIME_SECONDS: 'invalid',
      SESSION_ABSOLUTE_LIFETIME_SECONDS: 'invalid',
    });
    expect(sessionIdleLifetimeSeconds(env)).toBe(3600);
    expect(sessionAbsoluteLifetimeSeconds(env)).toBe(3600);
  });
});

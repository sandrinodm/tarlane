import { testClient } from '@tarlane/db/test/client';

import type { Env } from '../env.ts';

/**
 * Creates a typed Effect SQL client for asserting D1 state in specs.
 *
 * Production code reaches D1 through the `Database` service instead.
 */
export function createDb(env: Env) {
  return testClient(env.DB);
}

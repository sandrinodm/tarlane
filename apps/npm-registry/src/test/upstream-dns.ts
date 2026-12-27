import type * as NetEffect from '@tarlane/net/effect';

import { vi } from 'vitest';

/**
 * Resolves every upstream hostname to a public address so passthrough tests never perform real
 * DNS-over-HTTPS lookups through the stubbed global fetch.
 *
 * `layerDoh` is a static of the `PublicDns` class, so the mock replaces it on the real class (every
 * importer sees the same service identity) instead of wrapping the module export.
 */
vi.mock('@tarlane/net/effect', async (importOriginal) => {
  const actual = await importOriginal<typeof NetEffect>();
  return {
    ...actual,
    PublicDns: Object.assign(actual.PublicDns, {
      layerDoh: actual.PublicDns.layerStatic({}, ['104.16.0.1']),
    }),
  };
});

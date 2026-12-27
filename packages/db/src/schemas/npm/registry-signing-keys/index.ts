import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Public keys retained so existing package signatures survive rotation.
 */
export const registrySigningKeys = table(
  'npm_registry_signing_keys',
  {
    keyId: Schema.String,
    publicKey: Schema.String,
  },
  [],
);

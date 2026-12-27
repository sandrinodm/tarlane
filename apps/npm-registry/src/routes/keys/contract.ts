import { Schema } from 'effect';

/**
 * Public signing key in npm's `/-/npm/v1/keys` shape.
 */
const RegistryKey = Schema.StructWithRest(
  Schema.Struct({
    /**
     * Key identifier referenced by package `dist.signatures` entries.
     */
    keyid: Schema.String,

    /**
     * Asymmetric key algorithm family advertised by the registry.
     */
    keytype: Schema.optionalKey(Schema.String),

    /**
     * Signature scheme used with this public key.
     */
    scheme: Schema.optionalKey(Schema.String),

    /**
     * Base64-encoded SubjectPublicKeyInfo public key material.
     */
    key: Schema.optionalKey(Schema.String),

    /**
     * ISO expiration timestamp for the key, or null when non-expiring.
     */
    expires: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
).annotate({ identifier: 'RegistryKey' });

/**
 * Keys that verify registry signatures.
 */
export const RegistryKeysResponse = Schema.Struct({
  /**
   * Public signing keys served by this registry and enabled passthrough upstreams.
   */
  keys: Schema.Array(RegistryKey),
}).annotate({
  identifier: 'RegistryKeysResponse',
});

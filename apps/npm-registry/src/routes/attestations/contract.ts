import { Schema } from 'effect';

/**
 * Sigstore attestations of one package version.
 */
export const AttestationsResponse = Schema.Struct({
  /**
   * Ordered list of Sigstore attestation bundles attached to the requested package version.
   */
  attestations: Schema.Array(Schema.Unknown),
}).annotate({ identifier: 'AttestationsResponse' });

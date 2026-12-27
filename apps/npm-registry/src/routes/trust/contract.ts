import { Schema } from 'effect';

/**
 * One trusted publisher configuration: a workload, enabled or disabled, with a direct publish grant
 * on the package.
 */
const TrustedPublisherConfig = Schema.Struct({
  /**
   * Workload grant identifier used when revoking a trusted publisher via `npm trust revoke`.
   */
  id: Schema.String.annotate({ description: 'Workload grant id, used by `npm trust revoke`.' }),

  /**
   * OIDC provider type that issues tokens for this workload.
   */
  type: Schema.String.annotate({ description: 'Provider that issues the OIDC tokens.' }),

  /**
   * Provider-specific claim matchers required for token exchange.
   */
  claims: Schema.Unknown.annotate({ description: 'Provider-specific claim selectors.' }),

  /**
   * Permissions granted to the workload on this package.
   */
  permissions: Schema.Array(Schema.Unknown),
}).annotate({ identifier: 'TrustedPublisherConfig' });

/**
 * Trusted publisher configurations of a package.
 */
export const TrustedPublishersResponse = Schema.Array(TrustedPublisherConfig).annotate({
  identifier: 'TrustedPublishersResponse',
});

/**
 * Body of `POST /-/package/:package/trust`. The runtime decoders are the strict
 * `@tarlane/trusted-publishing` schemas; this shape documents them.
 */
export const TrustedPublisherCreateBody = Schema.Array(
  Schema.Record(Schema.String, Schema.Unknown),
).annotate({
  identifier: 'TrustedPublisherCreateRequest',
});

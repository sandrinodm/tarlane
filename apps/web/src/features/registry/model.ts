/**
 * Aggregated registry management data loaded for the dashboard.
 */
export type RegistryManagementSnapshot = {
  /**
   * Dashboard-visible npm automation and admin tokens.
   */
  tokens: Array<Token>;

  /**
   * Whether older npm tokens exist beyond `tokens`.
   */
  tokensHasMore: boolean;

  /**
   * Recent audit events shown in the management view.
   */
  auditEvents: Array<AuditEvent>;

  /**
   * Whether older audit events exist beyond `auditEvents`.
   */
  auditHasMore: boolean;

  /**
   * Recent publish attempts shown for operational review.
   */
  publishAttempts: Array<PublishAttempt>;

  /**
   * Package records with dashboard operation metadata.
   */
  packageOperations: Array<PackageOperation>;
};

/**
 * Configuration values needed by the npm registry setup guide.
 */
export type RegistryGuideConfig = {
  /**
   * Public npm registry origin used in npm client commands.
   */
  registryUrl: string;

  /**
   * Dashboard-configurable npm passthrough settings.
   */
  passthrough: NpmPassthroughConfig;

  /**
   * Whether the public npm registry URL is explicitly configured.
   */
  isRegistryUrlConfigured: boolean;
};

/**
 * Dashboard shape for npm passthrough configuration.
 */
export type NpmPassthroughConfig = {
  /**
   * Global read-through switch.
   */
  enabled: boolean;

  /**
   * Minimum package version age required before passthrough exposure.
   */
  minReleaseAgeSeconds: number;

  /**
   * Ordered upstream registries configured for fallback.
   */
  upstreams: Array<NpmUpstreamRegistryConfig>;
};

/**
 * Dashboard shape for one upstream npm registry.
 */
export type NpmUpstreamRegistryConfig = {
  /**
   * Stable upstream identifier.
   */
  id: string;

  /**
   * Operator-facing label.
   */
  name: string;

  /**
   * Upstream registry base URL with any user information replaced by `***@`. Submitting it
   * unchanged keeps the stored credentials. Members only get the origin followed by `/…`, since a
   * path can hold an access token.
   */
  url: string;

  /**
   * Whether the stored URL carries credentials (shown redacted in `url`).
   */
  hasCredentials: boolean;

  /**
   * Whether this upstream participates in fallback.
   */
  enabled: boolean;

  /**
   * Fallback order after local registry lookup.
   */
  sortOrder: number;

  /**
   * Single upstream request timeout.
   */
  requestTimeoutMs: number;

  /**
   * Error fallback policy.
   */
  onError: 'stop' | 'continue';

  /**
   * Scopes (`@acme`) this upstream serves; empty serves every package.
   */
  scopes: Array<string>;
};

/**
 * One page of dashboard-visible npm tokens plus whether older tokens remain.
 */
export type ManagementTokenPage = {
  /**
   * Tokens in newest-first order.
   */
  tokens: Array<Token>;

  /**
   * Whether older tokens exist beyond this page.
   */
  hasMore: boolean;
};

/**
 * Npm token row projected for the registry management dashboard.
 */
export type Token = {
  /**
   * Token row identifier.
   */
  id: string;

  /**
   * Human-readable token name.
   */
  name: string;

  /**
   * Optional token description.
   */
  description: string | null;

  /**
   * Masked token secret used for display.
   */
  mask: string;

  /**
   * User id that owns the token.
   */
  ownerUserId: string;

  /**
   * Owner email when the owning user still exists.
   */
  ownerEmail: string | null;

  /**
   * Owner display name when present.
   */
  ownerDisplayName: string | null;

  /**
   * Token kind, such as admin or automation.
   */
  kind: string;

  /**
   * Legacy display flag for whether the token has publish capability.
   */
  readonly: boolean;

  /**
   * Whether token-level read capability is enabled.
   */
  canRead: boolean;

  /**
   * Whether token-level publish capability is enabled.
   */
  canPublish: boolean;

  /**
   * Unix timestamp for token revocation, when revoked.
   */
  revokedAt: number | null;

  /**
   * Unix timestamp for token expiration, when configured.
   */
  expiresAt: number | null;

  /**
   * Unix timestamp for last token usage, when known.
   */
  lastUsedAt: number | null;

  /**
   * Registry grants assigned to the token.
   */
  grants: Array<string>;

  /**
   * Unix timestamp for when the token was created.
   */
  createdAt: number;
};

/**
 * Audit event projected for the registry management dashboard.
 */
export type AuditEvent = {
  /**
   * Audit event identifier.
   */
  id: string;

  /**
   * Canonical audit event type.
   */
  eventType: string;

  /**
   * Actor category recorded with the event.
   */
  actorType: string;

  /**
   * Package name associated with the event, when applicable.
   */
  packageName: string | null;

  /**
   * Package version associated with the event, when applicable.
   */
  version: string | null;

  /**
   * Target category recorded with the event.
   */
  targetType: string | null;

  /**
   * Target identifier recorded with the event.
   */
  targetId: string | null;

  /**
   * Artifact kind recorded with the event.
   */
  artifactKind: string | null;

  /**
   * Display label for the actor.
   */
  actor: string | null;

  /**
   * IP address captured for the event, when known.
   */
  ipAddress: string | null;

  /**
   * User agent captured for the event, when known.
   */
  userAgent: string | null;

  /**
   * JSON payload recorded with the audit event.
   */
  payloadJson: string;

  /**
   * Unix timestamp for when the event occurred.
   */
  createdAt: number;
};

/**
 * One page of audit events plus whether older events remain.
 */
export type AuditEventPage = {
  /**
   * Events in newest-first order, already redacted for the viewer.
   */
  events: Array<AuditEvent>;

  /**
   * Whether older events exist beyond this page.
   */
  hasMore: boolean;
};

/**
 * Publish attempt projected for the registry management dashboard.
 */
type PublishAttempt = {
  /**
   * Publish attempt identifier.
   */
  id: string;

  /**
   * Package name being published.
   */
  packageName: string;

  /**
   * Package version being published.
   */
  version: string;

  /**
   * Current publish attempt status.
   */
  status: string;

  /**
   * R2 object key uploaded by the attempt, when present.
   */
  r2Key: string | null;

  /**
   * Error message captured for failed attempts.
   */
  errorMessage: string | null;

  /**
   * Unix timestamp for when the attempt started.
   */
  startedAt: number;

  /**
   * Unix timestamp for when the attempt finished.
   */
  finishedAt: number | null;
};

/**
 * Organization ownership fields attached to package operation data.
 */
type PackageOrganization = {
  /**
   * Internal organization id.
   */
  id: string;

  /**
   * Organization slug without the npm scope prefix.
   */
  slug: string;

  /**
   * Npm scope owned by the organization.
   */
  scope: string;

  /**
   * Human-readable organization label.
   */
  displayName: string;

  /**
   * Current lifecycle state for publish permissions.
   */
  status: 'active' | 'archived';
};

/**
 * Package operation data projected for dashboard package actions.
 */
export type PackageOperation = {
  /**
   * Package name.
   */
  name: string;

  /**
   * Current package visibility.
   */
  visibility: 'public' | 'private';

  /**
   * Latest package version, when one is available.
   */
  latestVersion: string | null;

  /**
   * Metadata revision used for npm cache invalidation.
   */
  metadataRev: string;

  /**
   * Source repository URL or shorthand, when configured.
   */
  sourceRepository: string | null;

  /**
   * Owning npm organization for scoped packages, when managed.
   */
  organization?: PackageOrganization | null;

  /**
   * Dist-tags keyed by tag name.
   */
  distTags: Record<string, string>;

  /**
   * Package versions available for dashboard operations.
   */
  versions: Array<{
    version: string;
    status: string;
    deprecated: string | null;

    /**
     * Whether a yank of this version still has files to move into quarantine. Only the package
     * detail sets it; the dashboard offers a "Finish yank" action for it.
     */
    quarantinePending?: boolean;
  }>;
};

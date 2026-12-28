import type { tokens } from '@tarlane/db';

/**
 * Result returned after creating a dashboard-managed npm token.
 */
export type TokenCreateResult = {
  /**
   * Token row identifier.
   */
  id: string;

  /**
   * Raw token secret shown once to the user.
   */
  secret: string;

  /**
   * Masked token secret for durable display.
   */
  mask: string;
};

/**
 * Summary of one dashboard-managed npm token in a paginated listing.
 */
export type NpmTokenSummary = {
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
   * Masked token secret for durable display.
   */
  mask: string;

  /**
   * Owning dashboard user id.
   */
  ownerUserId: string;

  /**
   * Email address of the owning user, when still present.
   */
  ownerEmail: string | null;

  /**
   * Display name of the owning user, when present.
   */
  ownerDisplayName: string | null;

  /**
   * Token kind.
   */
  kind: typeof tokens.Type.kind;

  /**
   * Whether the token is read-only.
   */
  readonly: boolean;

  /**
   * Whether the token can read packages.
   */
  canRead: boolean;

  /**
   * Whether the token can publish packages.
   */
  canPublish: boolean;

  /**
   * Revocation timestamp in Unix seconds, or null while active.
   */
  revokedAt: number | null;

  /**
   * Expiration timestamp in Unix seconds, or null when non-expiring.
   */
  expiresAt: number | null;

  /**
   * Most recent use timestamp in Unix seconds, or null if never used.
   */
  lastUsedAt: number | null;

  /**
   * Formatted scope grants (`entity:action:target`).
   */
  grants: Array<string>;

  /**
   * Creation timestamp in Unix seconds.
   */
  createdAt: number;
};

/**
 * One keyset-paginated page of dashboard-managed npm tokens.
 */
export type NpmTokenPage = {
  /**
   * Tokens on this page, newest first.
   */
  tokens: Array<NpmTokenSummary>;

  /**
   * Whether an older page follows.
   */
  hasMore: boolean;
};

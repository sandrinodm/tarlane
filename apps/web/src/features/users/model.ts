import type { UserRole } from '@tarlane/db';

/**
 * User management snapshot returned to dashboard administration screens.
 */
export type UserManagementSnapshot = {
  /**
   * Users with linked identity and session detail.
   */
  users: Array<User>;
};

/**
 * User row projected for management screens.
 */
export type User = {
  /**
   * Stable user identifier.
   */
  id: string;

  /**
   * Canonical user email address.
   */
  email: string;

  /**
   * Optional human-readable display name.
   */
  displayName: string | null;

  /**
   * Dashboard role.
   */
  role: UserRole;

  /**
   * Number of linked OAuth identities.
   */
  identityCount: number;

  /**
   * Number of currently usable browser sessions.
   */
  activeSessionCount: number;

  /**
   * Most recent session activity timestamp, if the user has sessions.
   */
  lastSeenAt: number | null;

  /**
   * Linked OAuth identities for this user.
   */
  identities: Array<UserIdentity>;

  /**
   * Browser sessions for this user without opaque cookie tokens.
   */
  sessions: Array<UserSession>;

  /**
   * Registry tokens owned by this user.
   */
  tokens: Array<UserToken>;

  /**
   * Unix timestamp for when the user was created.
   */
  createdAt: number;

  /**
   * Unix timestamp for the most recent profile update.
   */
  updatedAt: number;
};

/**
 * OAuth providers supported by dashboard login.
 */
type LoginProvider = 'google' | 'github' | 'okta' | 'auth0';

/**
 * OAuth identity row projected for user management.
 */
export type UserIdentity = {
  /**
   * Stable identity row identifier.
   */
  id: string;

  /**
   * OAuth login provider for this identity.
   */
  provider: LoginProvider;

  /**
   * Provider-specific subject identifier.
   */
  providerSubject: string;

  /**
   * Email address reported by the provider.
   */
  email: string;

  /**
   * Whether the provider reported the email address as verified.
   */
  emailVerified: boolean;

  /**
   * Serialized provider claims retained for inspection.
   */
  providerClaims: string;

  /**
   * Unix timestamp for when the identity was linked.
   */
  createdAt: number;

  /**
   * Unix timestamp for the most recent identity update.
   */
  updatedAt: number;
};

/**
 * Browser session row projected for user management.
 */
export type UserSession = {
  /**
   * Stable session row identifier.
   */
  id: string;

  /**
   * Most recent IP address observed for the session.
   */
  lastIp: string | null;

  /**
   * Unix timestamp for when the session was created.
   */
  createdAt: number;

  /**
   * Unix timestamp for the last session activity.
   */
  lastSeenAt: number;

  /**
   * Unix timestamp for idle session expiration.
   */
  idleExpiresAt: number;

  /**
   * Unix timestamp for absolute session expiration.
   */
  absoluteExpiresAt: number;

  /**
   * Current session status.
   */
  status: 'active' | 'expired';
};

/**
 * Registry token row projected into a user's profile.
 */
export type UserToken = {
  /**
   * Stable token row identifier.
   */
  id: string;

  /**
   * Human-readable token name.
   */
  name: string;

  /**
   * Optional human-readable token description.
   */
  description: string | null;

  /**
   * Masked token value safe for dashboard display.
   */
  mask: string;

  /**
   * Token kind recorded by the registry.
   */
  kind: string;

  /**
   * Whether the token grants read-only access.
   */
  readonly: boolean;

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
 * Result returned after creating a user-owned npm token.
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

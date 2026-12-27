import type { PackageRole, UserRole } from '@tarlane/db';
import type { DatabaseError } from '@tarlane/db/d1';
import type { Effect } from 'effect';

import { Context } from 'effect';

/**
 * Authenticated token identity used by registry route authorization.
 */
export type AuthToken = {
  /**
   * Stable token row identifier.
   */
  id: string;

  /**
   * Human-readable token name used in audit events.
   */
  name: string;

  /**
   * Token class controlling registry authorization behavior.
   */
  kind: 'admin' | 'automation' | 'oidc_session';

  /**
   * Legacy integer boolean indicating whether writes are forbidden.
   */
  readonly: number;

  /**
   * Integer boolean indicating whether reads are allowed.
   */
  canRead: number;

  /**
   * Integer boolean indicating whether publishes are allowed.
   */
  canPublish: number;

  /**
   * JSON-encoded CIDR allow-list enforced at request authentication.
   */
  cidrWhitelistJson: string;

  /**
   * Dashboard user who owns the token; null for trusted publishing sessions.
   */
  ownerUserId: string | null;

  /**
   * Current dashboard role of the owning user, read at authentication time; null for tokens without
   * an owner.
   */
  ownerRole: UserRole | null;

  /**
   * Unix timestamp of the last recorded use, used to throttle updates.
   */
  lastUsedAt: number | null;
};

/**
 * Package write operations that need more than read access.
 *
 * - `publish`: publish a new version (`npm publish`).
 * - `stage`: stage a version for approval (`npm stage publish`).
 * - `dist_tag`: add or remove dist-tags (`npm dist-tag`).
 * - `manage`: everything else that changes a package: unpublish, deprecate, access, trusted
 *   publishers, and hooks.
 */
export type PackageAction = 'publish' | 'stage' | 'dist_tag' | 'manage';

/**
 * Publish grants held by a token owner, as package names and organization scopes.
 */
export type OwnerGrants = {
  /**
   * Roles by package name for package grants.
   */
  packageNames: ReadonlyMap<string, PackageRole>;

  /**
   * Roles by organization scope (such as `@acme`) for organization grants.
   */
  scopes: ReadonlyMap<string, PackageRole>;
};

/**
 * Authentication facts about the request being handled, each resolved at most once per request no
 * matter how many gates and handlers ask.
 *
 * Provided per request by the route bridge, next to `IncomingRequest`. It is request-scoped state,
 * never shared between requests, so a revoked token or grant takes effect from the next request.
 */
export class RequestAuth extends Context.Service<
  RequestAuth,
  {
    /**
     * The request's authenticated token, or null for anonymous callers and tokens outside their
     * CIDR allow-list. A failed lookup is not remembered, so a later call retries.
     */
    readonly token: Effect.Effect<AuthToken | null, DatabaseError>;

    /**
     * The owner publish grants of a token. Remembered per token object, as a failed lookup is not.
     */
    readonly ownerGrants: (token: AuthToken) => Effect.Effect<OwnerGrants, DatabaseError>;

    /**
     * Clears cached per-request token and owner-grant lookups and re-authenticates the incoming
     * request against D1, so mutations committed after reading a streaming body observe revocation,
     * expiry, role demotion, and grant removal.
     */
    readonly refresh: Effect.Effect<AuthToken | null, DatabaseError>;
  }
>()('@tarlane/npm-registry/RequestAuth') {}

/**
 * Checks whether a token carries administrator power.
 *
 * Bootstrap `admin` tokens qualify, as do `automation` tokens whose owner currently has the
 * dashboard `admin` role. The owner's role is read on every request, so demoting a user immediately
 * strips their tokens. Trusted publishing sessions are never administrators.
 */
export function isAdminToken(token: AuthToken): boolean {
  return token.kind === 'admin' || (token.kind === 'automation' && token.ownerRole === 'admin');
}

/**
 * Checks whether publish and manage actions need an owner publish grant: only automation tokens
 * whose owner is not currently an administrator. Bootstrap admin tokens and trusted publishing
 * sessions are exempt.
 */
export function tokenRequiresPublishGrant(token: AuthToken): boolean {
  return token.kind === 'automation' && token.ownerRole !== 'admin';
}

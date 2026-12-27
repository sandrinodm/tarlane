import { Schema } from 'effect';

/**
 * One redacted token returned by `GET /-/npm/v1/tokens`.
 */
const TokenListItem = Schema.Struct({
  /**
   * Display name assigned to the token.
   */
  name: Schema.String,

  /**
   * Optional human-readable description of the token's purpose.
   */
  description: Schema.NullOr(Schema.String),

  /**
   * ISO expiration timestamp for the token, or null when non-expiring.
   */
  expiry: Schema.NullOr(Schema.String),

  /**
   * Unique identifier of the token record.
   */
  key: Schema.String,

  /**
   * Masked token prefix returned in place of the secret value.
   */
  token: Schema.String,

  /**
   * Whether the token is restricted to read-only registry operations.
   */
  readonly: Schema.Boolean,

  /**
   * Allowed CIDR ranges restricting where the token may be used.
   */
  cidr: Schema.Array(Schema.String),

  /**
   * Legacy npm alias for the token's CIDR allowlist.
   */
  cidr_whitelist: Schema.Array(Schema.String),

  /**
   * Whether the token has been revoked.
   */
  revoked: Schema.Boolean,

  /**
   * ISO timestamp when the token was created.
   */
  created: Schema.String,

  /**
   * ISO timestamp when the token was last updated.
   */
  updated: Schema.String,

  /**
   * ISO timestamp when the token was last used, or null if never used.
   */
  accessed: Schema.NullOr(Schema.String),

  /**
   * Granular package permissions attached to the token.
   */
  permissions: Schema.Array(
    Schema.Struct({
      /**
       * Resource kind governed by the permission entry.
       */
      name: Schema.Literal('package'),

      /**
       * Access level permitted on the resource (`read` or `write`).
       */
      action: Schema.Literals(['read', 'write']),
    }),
  ),

  /**
   * Package or organization scopes the token is restricted to.
   */
  scopes: Schema.Array(
    Schema.Struct({
      /**
       * Scope entry category such as `scope` or `package`.
       */
      type: Schema.String,

      /**
       * Target scope or package name.
       */
      name: Schema.String,
    }),
  ),
}).annotate({ identifier: 'TokenListItem' });

/**
 * Paginated token list in npm's shape.
 */
export const TokenListResponse = Schema.Struct({
  /**
   * Redacted token summaries on the requested page.
   */
  objects: Schema.Array(TokenListItem),

  /**
   * Total count of tokens owned by the authenticated caller.
   */
  total: Schema.Int,

  /**
   * Pagination links such as `next` when more token pages follow.
   */
  urls: Schema.Record(Schema.String, Schema.String),
}).annotate({ identifier: 'TokenListResponse' });

/**
 * Profile returned by `GET /-/npm/v1/user`.
 */
export const ProfileResponse = Schema.Struct({
  /**
   * Account username returned to `npm profile get`.
   */
  name: Schema.String,

  /**
   * Account email address, or null if unavailable.
   */
  email: Schema.NullOr(Schema.String),

  /**
   * Whether the account email address has been verified.
   */
  email_verified: Schema.Boolean,

  /**
   * Account full name, or null if unset.
   */
  fullname: Schema.NullOr(Schema.String),

  /**
   * Legacy npm two-factor indicator (always `false`; managed in the dashboard).
   */
  tfa: Schema.Literal(false),

  /**
   * ISO timestamp when the account was created, or null if unavailable.
   */
  created: Schema.NullOr(Schema.String),

  /**
   * ISO timestamp when the account was last updated, or null if unavailable.
   */
  updated: Schema.NullOr(Schema.String),
}).annotate({ identifier: 'ProfileResponse' });

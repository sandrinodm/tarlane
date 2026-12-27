import { Schema } from 'effect';

import { table } from '../shared.ts';

/**
 * Dashboard roles: administrators manage users and registry settings; members read everything and
 * manage only their own tokens and sessions.
 */
export const userRoles = ['admin', 'member'] as const;

/**
 * A dashboard role.
 */
export type UserRole = (typeof userRoles)[number];

/**
 * Dashboard users allowed to access the management app.
 */
export const users = table(
  'users',
  {
    /**
     * Stable dashboard user identifier.
     */
    id: Schema.String,

    /**
     * Canonical dashboard user email address.
     */
    email: Schema.String,

    /**
     * Optional human-readable display name for dashboard UI.
     */
    displayName: Schema.NullOr(Schema.String),

    /**
     * Dashboard role; rows created before roles existed are administrators. The column therefore
     * defaults to `admin`, so inserts must always state a role.
     */
    role: Schema.Literals(userRoles),

    /**
     * Unix timestamp for when the dashboard user was allowlisted.
     */
    createdAt: Schema.Int,

    /**
     * Unix timestamp for the most recent dashboard user metadata update.
     */
    updatedAt: Schema.Int,
  },
  ['createdAt', 'updatedAt'],
);

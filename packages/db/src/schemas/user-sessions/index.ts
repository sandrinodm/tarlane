import { Schema } from 'effect';

import { table } from '../shared.ts';

/**
 * Opaque D1-backed dashboard sessions.
 */
export const userSessions = table(
  'user_sessions',
  {
    /**
     * Stable database row identifier for the dashboard session.
     */
    id: Schema.String,

    /**
     * Dashboard user that owns this session.
     */
    userId: Schema.String,

    /**
     * Opaque session identifier stored in the browser session cookie.
     */
    sessionId: Schema.String,

    /**
     * Last client IP address observed for this session.
     */
    lastIp: Schema.NullOr(Schema.String),

    /**
     * Unix timestamp for when the session was created.
     */
    createdAt: Schema.Int,

    /**
     * Unix timestamp for the most recent successful session use.
     */
    lastSeenAt: Schema.Int,

    /**
     * Unix timestamp after which the session expires due to inactivity.
     */
    idleExpiresAt: Schema.Int,

    /**
     * Unix timestamp after which the session expires regardless of activity.
     */
    absoluteExpiresAt: Schema.Int,

    /**
     * Identity provider the user signed in with; null for sessions created before provider logout
     * support.
     */
    loginProvider: Schema.NullOr(Schema.Literals(['google', 'github', 'okta', 'auth0'])),

    /**
     * Stable provider subject (`sub`) of the identity used to sign in.
     */
    providerSubject: Schema.NullOr(Schema.String),

    /**
     * Identity provider session identifier (`sid`) from the ID token. It is not unique: several
     * dashboard sessions may share one provider session.
     */
    providerSessionId: Schema.NullOr(Schema.String),

    /**
     * Unix timestamp of the user's last authentication at the identity provider (`auth_time`), when
     * the provider reported it.
     */
    authTime: Schema.NullOr(Schema.Int),
  },
  ['createdAt', 'lastSeenAt'],
);

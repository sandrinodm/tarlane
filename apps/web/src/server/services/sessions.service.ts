import type { UserRole } from '@tarlane/db';
import type { DatabaseClient } from '@tarlane/db/d1';
import type { QueryError } from '@tarlane/db/sql';

import { Hashing, Ids } from '@tarlane/crypto';
import { users, userSessions } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Context, Effect, Layer, Schema } from 'effect';

import type { LoginProvider } from './users.service.ts';

import { encodeSessionToken, SESSION_TOKEN_BYTES } from '../auth/session-token.server.ts';
import { prefixedId } from '../ids.server.ts';
import { hashLogoutSid, hashLogoutSub } from './idp-logout.helpers.ts';

/**
 * Active user fields returned for a valid session token.
 */
export type SessionUser = {
  /**
   * Stable dashboard session identifier.
   */
  sessionId: string;

  /**
   * Stable user identifier.
   */
  userId: string;

  /**
   * User email.
   */
  email: string;

  /**
   * Optional dashboard display name.
   */
  displayName: string | null;

  /**
   * Dashboard role.
   */
  role: UserRole;
};

/**
 * Fields stored when a user session is created.
 */
export type CreateSessionInput = {
  /**
   * User the session belongs to.
   */
  userId: string;

  /**
   * Opaque bearer token; only its hash is stored.
   */
  token: string;

  /**
   * Client address at login, if known.
   */
  lastIp: string | null;

  /**
   * Creation time in Unix seconds.
   */
  now: number;

  /**
   * Time the session expires when idle, in Unix seconds.
   */
  idleExpiresAt: number;

  /**
   * Time the session expires regardless of activity, in Unix seconds.
   */
  absoluteExpiresAt: number;

  /**
   * Provider the user signed in with.
   */
  loginProvider: LoginProvider;

  /**
   * Subject identifier at the provider.
   */
  providerSubject: string;

  /**
   * Provider-side session id, when the provider issues one.
   */
  providerSessionId: string | null;

  /**
   * Time the user authenticated at the provider, in Unix seconds.
   */
  authTime: number | null;

  /**
   * When set, session creation returns `null` unless `users.email` matches case-insensitively and a
   * linked identity exists for `(userId, loginProvider, providerSubject)`.
   */
  expectedEmail?: string | undefined;

  /**
   * When set, session creation fails (returning `null`) if an IdP logout or Universal Logout
   * occurred at or after `min(authTime, loginStartedAt)` (or revoked the Auth0 `sid`).
   */
  loginStartedAt?: number | undefined;
};

/**
 * Why a guarded session was not created. `unknown_user`: the user was deleted. `email_mismatch`:
 * the user's allowlisted email changed. `identity_unlinked`: the provider identity was removed.
 * `provider_logout`: an identity provider logout covers the authentication this login relies on.
 * `logout_during_login`: a logout completed after this login started but does not cover the
 * authentication, so signing in again can reuse it. `session_rejected`: no guard rejects the login
 * any more, so the cause is unknown.
 */
export type SessionRejection =
  | 'unknown_user'
  | 'email_mismatch'
  | 'identity_unlinked'
  | 'provider_logout'
  | 'logout_during_login'
  | 'session_rejected';

/**
 * Runs one query against the session database; a failure is a defect.
 */
type SessionQuery = <A>(
  operation: string,
  run: (db: DatabaseClient) => Effect.Effect<A, QueryError>,
) => Effect.Effect<A>;

/**
 * Persisted dashboard user sessions.
 */
export class Sessions extends Context.Service<
  Sessions,
  {
    /**
     * Generates a URL-safe opaque session token (32 random bytes, base64url).
     */
    readonly newToken: Effect.Effect<string>;

    /**
     * Creates a persisted user session from an opaque bearer token and returns its row id, or
     * `null` when an atomic email, identity, or IdP-logout guard rejects creation.
     */
    readonly create: (input: CreateSessionInput) => Effect.Effect<string | null>;

    /**
     * Explains a `null` from `create` by evaluating its guards again. State can change in between,
     * so the answer is for messages and audit events and never grants a session. When several
     * guards reject the login, an account change is reported before a provider logout.
     */
    readonly explainRejection: (input: CreateSessionInput) => Effect.Effect<SessionRejection>;

    /**
     * Loads the user for an unexpired session token. An expired session is deleted; a valid one has
     * its idle expiry extended, capped at its absolute expiry.
     */
    readonly loadUser: (
      token: string,
      now: number,
      idleLifetimeSeconds: number,
    ) => Effect.Effect<SessionUser | null>;

    /**
     * Deletes a persisted user session by opaque bearer token.
     */
    readonly revoke: (token: string) => Effect.Effect<void>;
  }
>()('@tarlane/web/Sessions') {
  /**
   * Sessions over the dashboard database. A failed query is a defect.
   */
  static readonly layer: Layer.Layer<Sessions, never, Database | Hashing | Ids> = Layer.effect(
    Sessions,
    Effect.gen(function* () {
      const database = yield* Database;
      const hashing = yield* Hashing;
      const ids = yield* Ids;
      /**
       * Runs one query; a failure is a defect.
       */
      const query: SessionQuery = (operation, run) =>
        database.query(operation, run).pipe(Effect.orDie);
      /**
       * SHA-256 of a session token as lowercase hex.
       */
      const hashToken = (token: string) => hashing.digestHex('SHA-256', token);

      return Sessions.of({
        newToken: Effect.map(ids.randomBytes(SESSION_TOKEN_BYTES), encodeSessionToken),
        create: Effect.fn('Sessions.create')(function* (input) {
          const id = yield* prefixedId('ses').pipe(Effect.provideService(Ids, ids));
          const sessionIdHash = yield* hashToken(input.token);
          if (input.expectedEmail === undefined && input.loginStartedAt === undefined) {
            yield* insertPlainSession(query, { id, sessionIdHash, input });
            return id;
          }

          const guards = yield* buildSessionCreationGuards(hashing, input);
          const inserted = yield* query('userSessions.insert', (db) =>
            Sql.rows(
              { id: userSessions.fields.id },
              db`INSERT INTO "user_sessions" ("id", "user_id", "session_id", "last_ip", "created_at", "last_seen_at", "idle_expires_at", "absolute_expires_at", "login_provider", "provider_subject", "provider_session_id", "auth_time")
SELECT ${id}, ${input.userId}, ${sessionIdHash}, ${input.lastIp}, ${input.now}, ${input.now}, ${input.idleExpiresAt}, ${input.absoluteExpiresAt}, ${input.loginProvider}, ${input.providerSubject}, ${input.providerSessionId}, ${input.authTime}
WHERE ${Sql.and(...guards)}
RETURNING "id"`,
            ),
          );
          return inserted.length > 0 ? id : null;
        }),
        explainRejection: Effect.fn('Sessions.explainRejection')(function* (input) {
          return yield* evaluateRejection(query, hashing, input);
        }),
        loadUser: Effect.fn('Sessions.loadUser')(function* (token, now, idleLifetimeSeconds) {
          const sessionIdHash = yield* hashToken(token);
          const row = yield* query('userSessions.findByToken', (db) =>
            Sql.first(
              {
                sessionId: userSessions.fields.id,
                userId: users.fields.id,
                email: users.fields.email,
                displayName: users.fields.displayName,
                role: users.fields.role,
                idleExpiresAt: userSessions.fields.idleExpiresAt,
                absoluteExpiresAt: userSessions.fields.absoluteExpiresAt,
              },
              db`SELECT "user_sessions"."id" AS "sessionId",
  "users"."id" AS "userId",
  "users"."email",
  "users"."display_name" AS "displayName",
  "users"."role",
  "user_sessions"."idle_expires_at" AS "idleExpiresAt",
  "user_sessions"."absolute_expires_at" AS "absoluteExpiresAt"
FROM "user_sessions"
INNER JOIN "users" ON "user_sessions"."user_id" = "users"."id"
WHERE "user_sessions"."session_id" = ${sessionIdHash}`,
            ),
          );
          if (row === undefined) {
            return null;
          }

          if (row.idleExpiresAt <= now || row.absoluteExpiresAt <= now) {
            yield* query(
              'userSessions.deleteExpired',
              (db) =>
                db`DELETE FROM "user_sessions"
WHERE "user_sessions"."id" = ${row.sessionId}`,
            );
            return null;
          }

          yield* query(
            'userSessions.touch',
            (db) =>
              db`UPDATE "user_sessions" SET "last_seen_at" = ${now}, "idle_expires_at" = ${Math.min(now + idleLifetimeSeconds, row.absoluteExpiresAt)}
WHERE "user_sessions"."id" = ${row.sessionId}`,
          );

          return {
            sessionId: row.sessionId,
            userId: row.userId,
            email: row.email,
            displayName: row.displayName,
            role: row.role,
          } satisfies SessionUser;
        }),
        revoke: Effect.fn('Sessions.revoke')(function* (token) {
          const sessionIdHash = yield* hashToken(token);
          yield* query(
            'userSessions.delete',
            (db) =>
              db`DELETE FROM "user_sessions"
WHERE "user_sessions"."session_id" = ${sessionIdHash}`,
          );
        }),
      });
    }),
  );
}

/**
 * Inserts one unguarded session row for direct callers and tests without email or logout guards.
 */
function insertPlainSession(
  query: SessionQuery,
  params: {
    readonly id: string;
    readonly sessionIdHash: string;
    readonly input: CreateSessionInput;
  },
) {
  const { id, sessionIdHash, input } = params;
  return query(
    'userSessions.insert',
    (db) =>
      db`INSERT INTO "user_sessions" ${db.insert({
        id,
        userId: input.userId,
        sessionId: sessionIdHash,
        lastIp: input.lastIp,
        createdAt: input.now,
        lastSeenAt: input.now,
        idleExpiresAt: input.idleExpiresAt,
        absoluteExpiresAt: input.absoluteExpiresAt,
        loginProvider: input.loginProvider,
        providerSubject: input.providerSubject,
        providerSessionId: input.providerSessionId,
        authTime: input.authTime,
      })}`,
  );
}

/**
 * Builds the SQL guard predicates that keep an in-flight OAuth callback from creating a session
 * after an email change, identity unlink, Okta Universal Logout, or Auth0 Back-Channel Logout.
 */
const buildSessionCreationGuards = Effect.fnUntraced(function* (
  hashing: Hashing['Service'],
  input: CreateSessionInput,
) {
  const guards: Array<Sql.Fragment> = [];
  if (input.expectedEmail !== undefined) {
    guards.push(emailGuard(input.userId, input.expectedEmail), identityGuard(input));
  }

  guards.push(...(yield* buildLogoutGuards(hashing, input)));
  return guards;
});

/**
 * Evaluates the session creation guards one by one and names the first that rejects the login.
 */
const evaluateRejection = Effect.fnUntraced(function* (
  query: SessionQuery,
  hashing: Hashing['Service'],
  input: CreateSessionInput,
): Effect.fn.Return<SessionRejection> {
  const logoutGuards = yield* buildLogoutGuards(hashing, input);
  // The guards a login started now would meet with the same provider authentication.
  const retryGuards =
    input.loginStartedAt === undefined
      ? []
      : yield* buildLogoutGuards(hashing, { ...input, loginStartedAt: input.now });
  const row = yield* query('userSessions.explainRejection', (db) =>
    Sql.first(
      {
        userExists: Schema.Int,
        emailMatches: Schema.Int,
        identityLinked: Schema.Int,
        notLoggedOut: Schema.Int,
        canRetry: Schema.Int,
      },
      db`SELECT EXISTS (SELECT 1 FROM "users" WHERE "users"."id" = ${input.userId}) AS "userExists",
  ${input.expectedEmail === undefined ? sql`1` : emailGuard(input.userId, input.expectedEmail)} AS "emailMatches",
  ${input.expectedEmail === undefined ? sql`1` : identityGuard(input)} AS "identityLinked",
  ${logoutGuards.length === 0 ? sql`1` : Sql.and(...logoutGuards)} AS "notLoggedOut",
  ${retryGuards.length === 0 ? sql`1` : Sql.and(...retryGuards)} AS "canRetry"`,
    ),
  );
  if (row?.userExists === 0) {
    return 'unknown_user';
  }

  if (row?.emailMatches === 0) {
    return 'email_mismatch';
  }

  if (row?.identityLinked === 0) {
    return 'identity_unlinked';
  }

  if (row?.notLoggedOut === 0) {
    return row.canRetry === 0 ? 'provider_logout' : 'logout_during_login';
  }

  return 'session_rejected';
});

/**
 * SQL predicate that holds while the user still has the email the provider verified.
 */
function emailGuard(userId: string, expectedEmail: string): Sql.Fragment {
  return sql`EXISTS (SELECT 1 FROM "users" WHERE "users"."id" = ${userId} AND lower("users"."email") = ${expectedEmail.toLowerCase()})`;
}

/**
 * SQL predicate that holds while the provider identity is linked to the user.
 */
function identityGuard(input: CreateSessionInput): Sql.Fragment {
  return sql`EXISTS (SELECT 1 FROM "user_identities" WHERE "user_identities"."user_id" = ${input.userId} AND "user_identities"."provider" = ${input.loginProvider} AND "user_identities"."provider_subject" = ${input.providerSubject})`;
}

/**
 * Builds the SQL predicates that hold while no identity provider logout covers this login. Empty
 * when the login start is unknown.
 */
const buildLogoutGuards = Effect.fnUntraced(function* (
  hashing: Hashing['Service'],
  input: CreateSessionInput,
) {
  if (input.loginStartedAt === undefined) {
    return [];
  }

  const loginCutoff =
    input.authTime === null ? input.loginStartedAt : Math.min(input.authTime, input.loginStartedAt);
  const guards = [oktaRevocationGuard(input.userId, loginCutoff)];
  if (input.loginProvider === 'auth0') {
    guards.push(yield* auth0RevocationGuard(hashing, input, loginCutoff));
  }

  return guards;
});

/**
 * SQL predicate rejecting session creation when Okta Universal Logout completed at or after
 * `loginCutoff`.
 */
function oktaRevocationGuard(userId: string, loginCutoff: number): Sql.Fragment {
  return sql`NOT EXISTS (
  SELECT 1 FROM "auth_logout_token_replays"
  WHERE "auth_logout_token_replays"."provider" = ${'okta'}
    AND "auth_logout_token_replays"."status" = ${'completed'}
    AND "auth_logout_token_replays"."target_user_id" = ${userId}
    AND "auth_logout_token_replays"."created_at" >= ${loginCutoff}
)`;
}

/**
 * SQL predicate rejecting Auth0 session creation when a completed Auth0 Back-Channel Logout revoked
 * the provider session id or subject at or after `loginCutoff`.
 */
const auth0RevocationGuard = Effect.fnUntraced(function* (
  hashing: Hashing['Service'],
  input: CreateSessionInput,
  loginCutoff: number,
) {
  const sidHash =
    input.providerSessionId === null
      ? null
      : yield* hashLogoutSid(hashing, input.providerSessionId);
  const subHash = yield* hashLogoutSub(hashing, input.providerSubject);
  const sidOnlyMatch =
    sidHash === null
      ? sql`0`
      : sql`json_extract("auth_logout_token_replays"."target_user_id", '$.sidHash') = ${sidHash}`;
  const sidOrLegacyMatch =
    sidHash === null
      ? sql`json_extract("auth_logout_token_replays"."target_user_id", '$.iat') >= ${loginCutoff}`
      : sql`json_extract("auth_logout_token_replays"."target_user_id", '$.sidHash') = ${sidHash}`;
  return sql`NOT EXISTS (
  SELECT 1 FROM "auth_logout_token_replays"
  WHERE "auth_logout_token_replays"."provider" = ${'auth0'}
    AND "auth_logout_token_replays"."status" = ${'completed'}
    AND "auth_logout_token_replays"."target_user_id" LIKE '{%'
    AND (
      (
        json_extract("auth_logout_token_replays"."target_user_id", '$.sidHash') IS NOT NULL
        AND json_extract("auth_logout_token_replays"."target_user_id", '$.subHash') IS NULL
        AND ${sidOnlyMatch}
      )
      OR (
        json_extract("auth_logout_token_replays"."target_user_id", '$.sidHash') IS NOT NULL
        AND json_extract("auth_logout_token_replays"."target_user_id", '$.subHash') = ${subHash}
        AND ${sidOrLegacyMatch}
      )
      OR (
        json_extract("auth_logout_token_replays"."target_user_id", '$.sidHash') IS NULL
        AND json_extract("auth_logout_token_replays"."target_user_id", '$.subHash') = ${subHash}
        AND json_extract("auth_logout_token_replays"."target_user_id", '$.iat') >= ${loginCutoff}
      )
    )
)`;
});

/**
 * Reads the user of a live session without extending or deleting it, for audit context. Returns
 * null for an unknown or expired session. A failed query is a defect.
 */
export const peekSessionUser = Effect.fn('Sessions.peekSessionUser')(function* (
  token: string,
  now: number,
) {
  const database = yield* Database;
  const sessionIdHash = yield* (yield* Hashing).digestHex('SHA-256', token);
  const row = yield* database
    .query('userSessions.peekByToken', (db) =>
      Sql.first(
        {
          sessionId: userSessions.fields.id,
          userId: users.fields.id,
          email: users.fields.email,
          displayName: users.fields.displayName,
          role: users.fields.role,
          idleExpiresAt: userSessions.fields.idleExpiresAt,
          absoluteExpiresAt: userSessions.fields.absoluteExpiresAt,
        },
        db`SELECT "user_sessions"."id" AS "sessionId",
  "users"."id" AS "userId",
  "users"."email",
  "users"."display_name" AS "displayName",
  "users"."role",
  "user_sessions"."idle_expires_at" AS "idleExpiresAt",
  "user_sessions"."absolute_expires_at" AS "absoluteExpiresAt"
FROM "user_sessions"
INNER JOIN "users" ON "user_sessions"."user_id" = "users"."id"
WHERE "user_sessions"."session_id" = ${sessionIdHash}`,
      ),
    )
    .pipe(Effect.orDie);
  if (row === undefined || row.idleExpiresAt <= now || row.absoluteExpiresAt <= now) {
    return null;
  }

  return {
    sessionId: row.sessionId,
    userId: row.userId,
    email: row.email,
    displayName: row.displayName,
    role: row.role,
  } satisfies SessionUser;
});

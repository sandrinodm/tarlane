import type { Hashing } from '@tarlane/crypto';
import type { dockerCredentials, tokens, userSessions } from '@tarlane/db';
import type { Database, DatabaseClient } from '@tarlane/db/d1';
import type { BatchItem, Fragment, QueryError } from '@tarlane/db/sql';

import { Ids } from '@tarlane/crypto';
import { authLogoutTokenReplays } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Schema } from 'effect';

import { prefixedId } from '../ids.server.ts';
import { buildProviderLogoutAuditStatement } from './audit-logs.service.ts';

/**
 * Seconds a session may have been created after the token `iat` and still be ended, which absorbs
 * clock differences between the identity provider and this worker. Sessions created later are
 * kept.
 */
const SESSION_CREATED_TOLERANCE_SECONDS = 60;

/**
 * Seconds a replay record outlives the token `exp`, matching the accepted clock skew.
 */
const REPLAY_RETENTION_SECONDS = 60;

/**
 * Stored expiry of a replay record. The column holds whole seconds and a token `exp` may be
 * fractional, so it is rounded up: the record never expires before the token does.
 */
export function replayExpiresAt(exp: number): number {
  return Math.ceil(exp) + REPLAY_RETENTION_SECONDS;
}

/**
 * Extra seconds every replay record, pending or completed, survives beyond its stored expiry (`exp +
 * REPLAY_RETENTION_SECONDS`) before cleanup removes it.
 *
 * The grace only has to cover requests already in flight: a token is accepted only while `now < exp +
 * 60` (`CLOCK_TOLERANCE_SECONDS`) and, for Okta, while `iat` is at most 10 minutes old (5 for
 * Auth0), so once the stored expiry has passed no request carrying that token can start again. A
 * request verified in its last accepted second still reads the record afterwards: `claimJti` must
 * see a completed record (or `bindJtiTarget` and the revocation batch a pending one) instead of
 * claiming the token afresh with another body. One day is far beyond any request duration, and the
 * table stays small because rows are written only for verified tokens, so it holds at most one day
 * of IdP logout requests. Completed and pending records share the grace: the extra rows are cheap
 * and one predicate leaves no status-dependent edge.
 */
const REPLAY_CLEANUP_GRACE_SECONDS = 24 * 60 * 60;

/**
 * Message of the defect raised when a replay record is missing or unfinished. The endpoint answers
 * it with a 500, so the sender retries.
 */
export const REPLAY_UNFINISHED_MESSAGE = 'logout_replay_unfinished';

/**
 * Attempts `claimJti` makes before giving up, because a replay record can vanish between the insert
 * and the read.
 */
export const CLAIM_ATTEMPTS = 2;

/**
 * Most distinct user ids an Okta email lookup returns. Two is enough to tell an ambiguous address
 * from a unique one.
 */
export const OKTA_EMAIL_MATCH_LIMIT = 2;

/**
 * Outcome of applying a verified logout request.
 */
export type LogoutOutcome = {
  /**
   * Whether the token identifier had already been consumed, so nothing changed.
   */
  replayed: boolean;

  /**
   * Number of dashboard sessions ended.
   */
  sessionsRevoked: number;

  /**
   * Number of npm tokens and Docker credentials revoked.
   */
  tokensRevoked: number;
};

/**
 * Input for ending the sessions named by an Auth0 back-channel logout token.
 */
export type Auth0LogoutInput = {
  /**
   * Exact Auth0 issuer.
   */
  issuer: string;

  /**
   * Token identifier, hashed before it is stored.
   */
  jti: string;

  /**
   * Token issue time in Unix seconds.
   */
  iat: number;

  /**
   * Token expiry in Unix seconds.
   */
  exp: number;

  /**
   * Auth0 session identifier, when the token has one.
   */
  sid: string | null;

  /**
   * Subject, when the token has one.
   */
  sub: string | null;

  /**
   * Time of the request in Unix seconds.
   */
  now: number;
};

/**
 * The dashboard user an Okta revocation request resolved and how it named them.
 */
export type OktaRevocationTarget = {
  /**
   * Dashboard user whose sessions end.
   */
  userId: string;

  /**
   * How the request named the user.
   */
  subjectFormat: 'email' | 'iss_sub';
};

/**
 * Input for ending a user's sessions for an Okta Global Token Revocation request.
 */
export type OktaRevocationInput = {
  /**
   * Token identifier of the request, marked completed in the same batch.
   */
  jti: string;

  /**
   * Exact Okta org issuer.
   */
  issuer: string;

  /**
   * Token expiry in Unix seconds.
   */
  exp: number;

  /**
   * Dashboard user whose sessions end.
   */
  userId: string;

  /**
   * How the request named the user.
   */
  subjectFormat: 'email' | 'iss_sub';

  /**
   * Whether npm tokens and Docker credentials are revoked as well.
   */
  revokeRegistryTokens: boolean;

  /**
   * Time of the request in Unix seconds.
   */
  now: number;
};

/**
 * Identifies a consumed logout token.
 */
export type LogoutJtiKey = {
  /**
   * Identity provider that issued the token.
   */
  provider: 'auth0' | 'okta';

  /**
   * Exact issuer.
   */
  issuer: string;

  /**
   * Token identifier, hashed before it is stored.
   */
  jti: string;
};

/**
 * State of a token identifier when a request presents it.
 */
export type JtiClaim =
  | {
      /**
       * The identifier was unused and is now recorded as pending.
       */
      state: 'fresh';
    }
  | {
      /**
       * An earlier request finished: nothing is left to repeat.
       */
      state: 'completed';
    }
  | {
      /**
       * An earlier request consumed the identifier but its effect has not committed; `target` is
       * the user it resolved, if it got that far.
       */
      state: 'pending';
      target: OktaRevocationTarget | null;
    };

/**
 * Shared dependencies bound to an {@link IdpLogout} runtime instance.
 */
export type IdpLogoutRuntime = {
  /**
   * Database service for queries and batches.
   */
  readonly database: Database['Service'];

  /**
   * Hashing service for token identifiers.
   */
  readonly hashing: Hashing['Service'];

  /**
   * Identifier generator for audit log rows.
   */
  readonly ids: Ids['Service'];

  /**
   * Runs one query; a failure is a defect.
   */
  readonly query: <A>(
    operation: string,
    run: (client: DatabaseClient) => Effect.Effect<A, QueryError>,
  ) => Effect.Effect<A>;
};

/**
 * Input describing one atomic logout batch.
 */
export type LogoutBatchInput = {
  /**
   * Identity provider that initiated the logout.
   */
  readonly provider: 'auth0' | 'okta';

  /**
   * Exact issuer string.
   */
  readonly issuer: string;

  /**
   * Whether to insert a new replay record or complete a pending one.
   */
  readonly replay: { readonly mode: 'insert' | 'complete'; readonly jti: string };

  /**
   * Optional revocation target metadata stored on an insert-mode replay record (used by Auth0
   * back-channel logout to reject in-flight logins for the revoked session or subject).
   */
  readonly replayTarget?: string | null;

  /**
   * Token expiry in Unix seconds.
   */
  readonly exp: number;

  /**
   * Request timestamp in Unix seconds.
   */
  readonly now: number;

  /**
   * Count of dashboard sessions expected to be revoked.
   */
  readonly sessionsRevoked: number;

  /**
   * Count of registry tokens expected to be revoked.
   */
  readonly tokensRevoked: number;

  /**
   * Builds the domain delete/update statements for the batch.
   */
  readonly buildStatements: (
    client: DatabaseClient,
    guard: Fragment | undefined,
  ) => Array<BatchItem>;

  /**
   * Audit log details appended to the batch.
   */
  readonly audit: Omit<
    Parameters<typeof buildProviderLogoutAuditStatement>[1],
    'id' | 'provider' | 'now'
  >;
};

/**
 * Hashes a JWT `jti` so the raw identifier is never stored.
 */
export function hashLogoutJti(hashing: Hashing['Service'], jti: string): Effect.Effect<string> {
  return hashing.digestHex('SHA-256', `logout-jti:${jti}`);
}

/**
 * Hashes an Auth0 `sid` for revocation watermark checks without storing the raw session id.
 */
export function hashLogoutSid(hashing: Hashing['Service'], sid: string): Effect.Effect<string> {
  return hashing.digestHex('SHA-256', `logout-sid:${sid}`);
}

/**
 * Hashes an Auth0 `sub` for revocation watermark checks without storing the raw subject.
 */
export function hashLogoutSub(hashing: Hashing['Service'], sub: string): Effect.Effect<string> {
  return hashing.digestHex('SHA-256', `logout-sub:${sub}`);
}

/**
 * Counts the rows of a table matching a condition.
 */
export function countMatchingRows(
  runtime: IdpLogoutRuntime,
  operation: string,
  table: typeof userSessions | typeof tokens | typeof dockerCredentials,
  condition: Fragment,
): Effect.Effect<number> {
  return runtime
    .query(operation, (client) =>
      Sql.first(
        { total: Schema.Int },
        client`SELECT count(*) AS total FROM ${client(table.tableName)} WHERE ${condition}`,
      ),
    )
    .pipe(Effect.map((row) => row?.total ?? 0));
}

/**
 * Condition selecting one replay record.
 */
export function replayKey(key: {
  provider: 'auth0' | 'okta';
  issuer: string;
  jtiHash: string;
}): Fragment {
  return Sql.and(
    sql`"auth_logout_token_replays"."provider" = ${key.provider}`,
    sql`"auth_logout_token_replays"."issuer" = ${key.issuer}`,
    sql`"auth_logout_token_replays"."jti_hash" = ${key.jtiHash}`,
  );
}

/**
 * Reads the target bound to a replay record, or null when none was bound.
 */
export function storedTarget(row: {
  targetUserId: string | null;
  targetSubjectFormat: 'email' | 'iss_sub' | null;
}): OktaRevocationTarget | null {
  return row.targetUserId === null || row.targetSubjectFormat === null
    ? null
    : { userId: row.targetUserId, subjectFormat: row.targetSubjectFormat };
}

/**
 * Replay records, pending or completed, whose cleanup grace has elapsed: no request that can still
 * read them is in flight.
 */
function expiredReplays(now: number): Fragment {
  return sql`"auth_logout_token_replays"."expires_at" < ${now - REPLAY_CLEANUP_GRACE_SECONDS}`;
}

/**
 * Builds the SQL predicate selecting Auth0 sessions matched by a back-channel logout token.
 */
export function buildAuth0SessionCondition(input: Auth0LogoutInput): Fragment {
  const createdBefore = sql`"user_sessions"."created_at" <= ${input.iat + SESSION_CREATED_TOLERANCE_SECONDS}`;
  let target: Fragment | undefined;
  if (input.sid === null) {
    target = sql`"user_sessions"."provider_subject" = ${input.sub ?? ''}`;
  } else if (input.sub === null) {
    target = sql`"user_sessions"."provider_session_id" = ${input.sid}`;
  } else {
    // Sessions created before the session id was stored have none, so the
    // subject is all they can be matched by.
    target = Sql.or(
      Sql.and(
        sql`"user_sessions"."provider_session_id" = ${input.sid}`,
        sql`"user_sessions"."provider_subject" = ${input.sub}`,
      ),
      Sql.and(
        sql`"user_sessions"."provider_session_id" IS NULL`,
        sql`"user_sessions"."provider_subject" = ${input.sub}`,
      ),
    );
  }

  return Sql.and(sql`"user_sessions"."login_provider" = ${'auth0'}`, target, createdBefore);
}

/**
 * Builds the SQL predicates and batch statements for an Okta Global Token Revocation request.
 */
export function buildOktaRevocationStatements(
  client: DatabaseClient,
  input: OktaRevocationInput,
  guard: Fragment | undefined,
  conditions: { readonly npm: Fragment; readonly docker: Fragment },
): Array<BatchItem> {
  const statements: Array<BatchItem> = [
    client`DELETE FROM "user_sessions"
WHERE ${Sql.and(sql`"user_sessions"."user_id" = ${input.userId}`, guard)}`,
  ];
  if (input.revokeRegistryTokens) {
    statements.push(
      client`DELETE FROM "docker_bearer_sessions"
WHERE ${Sql.and(
        sql`"docker_bearer_sessions"."credential_id" IN ${sql`(SELECT "docker_credentials"."id"
FROM "docker_credentials"
WHERE "docker_credentials"."owner_user_id" = ${input.userId})`}`,
        guard,
      )}`,
      client`UPDATE "npm_tokens" SET "revoked_at" = ${input.now}, "updated_at" = ${input.now}
WHERE ${Sql.and(conditions.npm, guard)}`,
      client`UPDATE "docker_credentials" SET "revoked_at" = ${input.now}, "updated_at" = ${input.now}
WHERE ${Sql.and(conditions.docker, guard)}`,
    );
  }

  return statements;
}

/**
 * Executes the D1 batch statements for either an insert-mode or complete-mode logout request.
 */
function executeLogoutBatch(
  client: DatabaseClient,
  input: LogoutBatchInput,
  batch: { readonly jtiHash: string; readonly auditId: string; readonly pending: Fragment },
): Effect.Effect<boolean, QueryError> {
  const guard =
    input.replay.mode === 'complete'
      ? sql`EXISTS (SELECT 1
FROM "auth_logout_token_replays"
WHERE ${batch.pending})`
      : undefined;
  const audit = buildProviderLogoutAuditStatement(
    client,
    { ...input.audit, id: batch.auditId, provider: input.provider, now: input.now },
    guard,
  );
  if (input.replay.mode === 'insert') {
    return Sql.batch(client, [
      client`DELETE FROM "auth_logout_token_replays"
WHERE ${expiredReplays(input.now)}`,
      client`INSERT INTO "auth_logout_token_replays" ${client.insert({
        provider: input.provider,
        issuer: input.issuer,
        jtiHash: batch.jtiHash,
        expiresAt: replayExpiresAt(input.exp),
        createdAt: input.now,
        targetUserId: input.replayTarget ?? null,
      })}`,
      ...input.buildStatements(client, guard),
      audit,
    ]).pipe(Effect.as(true));
  }

  return Sql.batch(client, [
    client`DELETE FROM "auth_logout_token_replays"
WHERE ${expiredReplays(input.now)}`,
    ...input.buildStatements(client, guard),
    audit,
    // Last, so every statement above still saw the record pending.
    Sql.rows(
      { jtiHash: authLogoutTokenReplays.fields.jtiHash },
      client`UPDATE "auth_logout_token_replays" SET "status" = ${'completed'}
WHERE ${batch.pending}
RETURNING "jti_hash" AS "jtiHash"`,
    ),
  ]).pipe(
    Effect.map((results) => {
      const completed: unknown = results.at(-1);
      return Array.isArray(completed) && completed.length > 0;
    }),
  );
}

/**
 * Applies the statements and writes the audit event atomically. With a token identifier (`insert`),
 * the replay record joins the batch and a conflicting identifier fails the whole batch, which is
 * reported as a replay. With `complete`, the identifier was claimed earlier: every statement and
 * the audit event apply only while the record is still pending, and the batch ends by marking it
 * completed, so of two concurrent retries only the first to commit acts and the other is reported
 * as a replay.
 */
export const runLogoutBatch = Effect.fnUntraced(function* (
  runtime: IdpLogoutRuntime,
  input: LogoutBatchInput,
) {
  const jtiHash = yield* hashLogoutJti(runtime.hashing, input.replay.jti);
  const auditId = yield* prefixedId('evt').pipe(Effect.provideService(Ids, runtime.ids));
  const key = replayKey({ provider: input.provider, issuer: input.issuer, jtiHash });
  const pending = Sql.and(key, sql`"auth_logout_token_replays"."status" = ${'pending'}`);
  const result = yield* runtime.database
    .query('authLogoutTokenReplays.applyBatch', (client) =>
      executeLogoutBatch(client, input, { jtiHash, auditId, pending }),
    )
    .pipe(
      // Any failed batch re-checks for a replay, as the try/catch did.
      Effect.catchTag('DatabaseError', (error) => Effect.succeed(error)),
    );
  if (result === true) {
    return {
      replayed: false,
      sessionsRevoked: input.sessionsRevoked,
      tokensRevoked: input.tokensRevoked,
    } satisfies LogoutOutcome;
  }

  if (result === false) {
    const existing = yield* runtime.query('authLogoutTokenReplays.findCompletedState', (client) =>
      Sql.first(
        { status: authLogoutTokenReplays.fields.status },
        client`SELECT "auth_logout_token_replays"."status"
FROM "auth_logout_token_replays"
WHERE ${key}`,
      ),
    );
    if (existing?.status !== 'completed') {
      return yield* Effect.die(new Error(REPLAY_UNFINISHED_MESSAGE));
    }

    return { replayed: true, sessionsRevoked: 0, tokensRevoked: 0 } satisfies LogoutOutcome;
  }

  if (input.replay.mode === 'complete') {
    return yield* Effect.die(result);
  }

  const existing = yield* runtime.query('authLogoutTokenReplays.findByHash', (client) =>
    Sql.first(
      { jtiHash: authLogoutTokenReplays.fields.jtiHash },
      client`SELECT "auth_logout_token_replays"."jti_hash" AS "jtiHash"
FROM "auth_logout_token_replays"
WHERE ${key}`,
    ),
  );
  if (existing === undefined) {
    return yield* Effect.die(result);
  }

  return { replayed: true, sessionsRevoked: 0, tokensRevoked: 0 } satisfies LogoutOutcome;
});

import { Hashing, Ids } from '@tarlane/crypto';
import {
  authLogoutTokenReplays,
  dockerCredentials,
  tokens,
  userIdentities,
  userSessions,
} from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Context, Effect, Layer, Schema } from 'effect';

import type {
  Auth0LogoutInput,
  IdpLogoutRuntime,
  JtiClaim,
  LogoutJtiKey,
  LogoutOutcome,
  OktaRevocationInput,
  OktaRevocationTarget,
} from './idp-logout.helpers.ts';

import {
  buildAuth0SessionCondition,
  buildOktaRevocationStatements,
  CLAIM_ATTEMPTS,
  countMatchingRows,
  hashLogoutJti,
  hashLogoutSid,
  hashLogoutSub,
  OKTA_EMAIL_MATCH_LIMIT,
  REPLAY_UNFINISHED_MESSAGE,
  replayExpiresAt,
  replayKey,
  runLogoutBatch,
  storedTarget,
} from './idp-logout.helpers.ts';

export type {
  Auth0LogoutInput,
  JtiClaim,
  LogoutJtiKey,
  LogoutOutcome,
  OktaRevocationInput,
  OktaRevocationTarget,
} from './idp-logout.helpers.ts';

/**
 * JSON codec for the hashed Auth0 back-channel logout target stored alongside the replay record.
 */
const encodeAuth0RevocationTarget = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      /**
       * Token issue timestamp in Unix seconds. A JWT NumericDate may be fractional, and it is kept
       * exact because in-flight logins are compared with it.
       */
      iat: Schema.Finite,

      /**
       * SHA-256 hex digest of the revoked Auth0 session id, or null.
       */
      sidHash: Schema.NullOr(Schema.String),

      /**
       * SHA-256 hex digest of the revoked Auth0 subject, or null.
       */
      subHash: Schema.NullOr(Schema.String),
    }),
  ),
);

/**
 * Builds the Auth0 and Okta session-revocation handlers bound to an {@link IdpLogoutRuntime}.
 */
function makeLogoutRevocationHandlers(runtime: IdpLogoutRuntime) {
  return {
    applyAuth0Logout: Effect.fn('IdpLogout.applyAuth0Logout')(function* (input: Auth0LogoutInput) {
      const condition = buildAuth0SessionCondition(input);
      const sessionsRevoked = yield* countMatchingRows(
        runtime,
        'userSessions.countAuth0',
        userSessions,
        condition,
      );
      const sidHash = input.sid === null ? null : yield* hashLogoutSid(runtime.hashing, input.sid);
      const subHash = input.sub === null ? null : yield* hashLogoutSub(runtime.hashing, input.sub);
      const replayTarget = encodeAuth0RevocationTarget({ iat: input.iat, sidHash, subHash });
      return yield* runLogoutBatch(runtime, {
        provider: 'auth0',
        issuer: input.issuer,
        replay: { mode: 'insert', jti: input.jti },
        replayTarget,
        exp: input.exp,
        now: input.now,
        sessionsRevoked,
        tokensRevoked: 0,
        buildStatements: (client) => [
          client`DELETE FROM "user_sessions"
WHERE ${condition}`,
        ],
        audit: {
          eventType: 'auth.logout.backchannel',
          targetUserId: null,
          payload: {
            sessionsRevoked,
            sidPresent: input.sid !== null,
            subjectPresent: input.sub !== null,
          },
        },
      });
    }),
    applyOktaRevocation: Effect.fn('IdpLogout.applyOktaRevocation')(function* (
      input: OktaRevocationInput,
    ) {
      const sessionsRevoked = yield* countMatchingRows(
        runtime,
        'userSessions.countByUser',
        userSessions,
        sql`"user_sessions"."user_id" = ${input.userId}`,
      );
      const npmCondition = Sql.and(
        sql`"npm_tokens"."owner_user_id" = ${input.userId}`,
        sql`"npm_tokens"."kind" IN ${Sql.list(['admin', 'automation'])}`,
        sql`"npm_tokens"."revoked_at" IS NULL`,
      );
      const dockerCondition = Sql.and(
        sql`"docker_credentials"."owner_user_id" = ${input.userId}`,
        sql`"docker_credentials"."revoked_at" IS NULL`,
      );
      const tokensRevoked = input.revokeRegistryTokens
        ? (yield* countMatchingRows(runtime, 'tokens.countRevocable', tokens, npmCondition)) +
          (yield* countMatchingRows(
            runtime,
            'dockerCredentials.countRevocable',
            dockerCredentials,
            dockerCondition,
          ))
        : 0;
      return yield* runLogoutBatch(runtime, {
        provider: 'okta',
        issuer: input.issuer,
        replay: { mode: 'complete', jti: input.jti },
        exp: input.exp,
        now: input.now,
        sessionsRevoked,
        tokensRevoked,
        buildStatements: (client, guard) =>
          buildOktaRevocationStatements(client, input, guard, {
            npm: npmCondition,
            docker: dockerCondition,
          }),
        audit: {
          eventType: 'auth.logout.universal',
          targetUserId: input.userId,
          payload: {
            sessionsRevoked,
            subjectFormat: input.subjectFormat,
            tokensRevoked,
            registryTokensRevoked: input.revokeRegistryTokens,
          },
        },
      });
    }),
  };
}

/**
 * Builds the Okta user identity lookup handlers bound to an {@link IdpLogoutRuntime}.
 */
function makeOktaLookupHandlers(runtime: IdpLogoutRuntime) {
  return {
    findUserIdsByOktaEmail: Effect.fn('IdpLogout.findUserIdsByOktaEmail')(function* (
      email: string,
    ) {
      const rows = yield* runtime.query('userIdentities.findOktaByEmail', (client) =>
        Sql.rows(
          { userId: userIdentities.fields.userId },
          client`SELECT DISTINCT "user_identities"."user_id" AS "userId"
FROM "user_identities"
WHERE (("user_identities"."provider" = ${'okta'}) AND (lower("user_identities"."email") = ${email.trim().toLowerCase()})) LIMIT ${OKTA_EMAIL_MATCH_LIMIT}`,
        ),
      );
      return rows.map((row) => row.userId);
    }),
    findUserIdByOktaSubject: Effect.fn('IdpLogout.findUserIdByOktaSubject')(function* (
      subject: string,
    ) {
      const row = yield* runtime.query('userIdentities.findOktaBySubject', (client) =>
        Sql.first(
          { userId: userIdentities.fields.userId },
          client`SELECT "user_identities"."user_id" AS "userId"
FROM "user_identities"
WHERE (("user_identities"."provider" = ${'okta'}) AND ("user_identities"."provider_subject" = ${subject}))`,
        ),
      );
      return row?.userId ?? null;
    }),
  };
}

/**
 * Reads the current status and bound target of one logout replay record.
 */
function findReplayState(
  runtime: IdpLogoutRuntime,
  operation: string,
  key: ReturnType<typeof replayKey>,
) {
  return runtime.query(operation, (client) =>
    Sql.first(
      {
        status: authLogoutTokenReplays.fields.status,
        targetUserId: authLogoutTokenReplays.fields.targetUserId,
        targetSubjectFormat: authLogoutTokenReplays.fields.targetSubjectFormat,
      },
      client`SELECT "auth_logout_token_replays"."status", "auth_logout_token_replays"."target_user_id" AS "targetUserId", "auth_logout_token_replays"."target_subject_format" AS "targetSubjectFormat"
FROM "auth_logout_token_replays"
WHERE ${key}`,
    ),
  );
}

/**
 * Builds the JTI replay claim, target-binding, and completion handlers.
 */
function makeLogoutReplayHandlers(runtime: IdpLogoutRuntime) {
  return {
    claimJti: Effect.fn('IdpLogout.claimJti')(function* (
      input: LogoutJtiKey & { exp: number; now: number },
    ) {
      const jtiHash = yield* hashLogoutJti(runtime.hashing, input.jti);
      const key = replayKey({ provider: input.provider, issuer: input.issuer, jtiHash });
      // A record can vanish between the insert and the read when expiry cleanup
      // deletes it. Completion never deletes a record, so the claim tries again
      // before giving up.
      for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt++) {
        const inserted = yield* runtime.query('authLogoutTokenReplays.claim', (client) =>
          Sql.rows(
            { jtiHash: authLogoutTokenReplays.fields.jtiHash },
            client`INSERT INTO "auth_logout_token_replays" ${client.insert({
              provider: input.provider,
              issuer: input.issuer,
              jtiHash,
              expiresAt: replayExpiresAt(input.exp),
              createdAt: input.now,
              status: 'pending',
            })}
ON CONFLICT DO NOTHING
RETURNING "jti_hash" AS "jtiHash"`,
          ),
        );
        if (inserted.length > 0) {
          return { state: 'fresh' } satisfies JtiClaim;
        }

        const existing = yield* findReplayState(runtime, 'authLogoutTokenReplays.findState', key);
        if (existing !== undefined) {
          return existing.status === 'completed'
            ? ({ state: 'completed' } satisfies JtiClaim)
            : ({ state: 'pending', target: storedTarget(existing) } satisfies JtiClaim);
        }
      }

      return yield* Effect.die(new Error('logout_replay_unstable'));
    }),
    bindJtiTarget: Effect.fn('IdpLogout.bindJtiTarget')(function* (
      input: LogoutJtiKey & { target: OktaRevocationTarget },
    ) {
      const jtiHash = yield* hashLogoutJti(runtime.hashing, input.jti);
      const key = replayKey({ provider: input.provider, issuer: input.issuer, jtiHash });
      const bound = yield* runtime.query('authLogoutTokenReplays.bindTarget', (client) =>
        Sql.rows(
          { jtiHash: authLogoutTokenReplays.fields.jtiHash },
          client`UPDATE "auth_logout_token_replays" SET "target_user_id" = ${input.target.userId}, "target_subject_format" = ${input.target.subjectFormat}
WHERE ${Sql.and(key, sql`"auth_logout_token_replays"."status" = ${'pending'}`, sql`"auth_logout_token_replays"."target_user_id" IS NULL`)}
RETURNING "jti_hash" AS "jtiHash"`,
        ),
      );
      if (bound.length > 0) {
        return input.target;
      }

      const existing = yield* findReplayState(
        runtime,
        'authLogoutTokenReplays.findBoundState',
        key,
      );
      if (existing === undefined) {
        return yield* Effect.die(new Error(REPLAY_UNFINISHED_MESSAGE));
      }

      return existing.status === 'pending' ? storedTarget(existing) : null;
    }),
    completeJti: Effect.fn('IdpLogout.completeJti')(function* (input: LogoutJtiKey) {
      const jtiHash = yield* hashLogoutJti(runtime.hashing, input.jti);
      // Only an unbound pending record: a bound one is completed by its revocation
      // batch alone.
      yield* runtime.query(
        'authLogoutTokenReplays.complete',
        (client) =>
          client`UPDATE "auth_logout_token_replays" SET "status" = ${'completed'}
WHERE ${Sql.and(replayKey({ provider: input.provider, issuer: input.issuer, jtiHash }), sql`"auth_logout_token_replays"."status" = ${'pending'}`, sql`"auth_logout_token_replays"."target_user_id" IS NULL`)}`,
      );
    }),
  };
}

/**
 * Database operations behind the identity-provider logout endpoints. A failed query is a defect.
 */
export class IdpLogout extends Context.Service<
  IdpLogout,
  {
    /**
     * Ends the dashboard sessions of an Auth0 back-channel logout token.
     *
     * Sessions match the Auth0 session id (and the subject, when the token has one) or, without a
     * session id, the subject. Sessions stored without a provider session id match by subject when
     * the token has both. Sessions created after the token was issued survive. Replay record,
     * deletes and audit commit in one batch.
     */
    readonly applyAuth0Logout: (input: Auth0LogoutInput) => Effect.Effect<LogoutOutcome>;

    /**
     * Ends every dashboard session of a user for an Okta Global Token Revocation request and, when
     * enabled, revokes the user's registry credentials. Sessions are not limited by creation time
     * because the request names no `iat` bound for them. The token identifier must already be
     * claimed with `claimJti`; deletes, revocations, the audit event and marking the identifier
     * completed commit in one batch, so a failed revocation leaves it pending and a retry repeats
     * it. Every statement of the batch applies only while the identifier is still pending, so of
     * two concurrent retries the second to commit changes nothing, writes no audit event and is
     * reported as `replayed`. When the batch changes nothing and the record is not completed (it is
     * gone, or still pending), nothing was revoked and this is not a replay: the effect dies with
     * `logout_replay_unfinished`, which the endpoint answers with a 500 so the sender retries.
     */
    readonly applyOktaRevocation: (input: OktaRevocationInput) => Effect.Effect<LogoutOutcome>;

    /**
     * Finds the dashboard users whose linked Okta identity carries an email address, ignoring case.
     * The identity email is refreshed on every verified Okta sign in, so users who never signed in
     * with Okta never match. Returns at most two distinct user ids so callers can detect an
     * ambiguous address.
     */
    readonly findUserIdsByOktaEmail: (email: string) => Effect.Effect<Array<string>>;

    /**
     * Finds the dashboard user pinned to an Okta subject.
     */
    readonly findUserIdByOktaSubject: (subject: string) => Effect.Effect<string | null>;

    /**
     * Records a token identifier as pending so the token cannot be used for another request,
     * without any other change. Reports the state of an identifier that was already recorded, so
     * only a completed one is acknowledged and a pending one is retried.
     */
    readonly claimJti: (
      input: LogoutJtiKey & { exp: number; now: number },
    ) => Effect.Effect<JtiClaim>;

    /**
     * Binds the user a pending identifier is for. The first binding wins, so a retry cannot name
     * another user. Succeeds with the binding in force, or null when the identifier is already
     * completed with nothing to repeat. When the record is gone, no binding can be in force, so the
     * effect dies with `logout_replay_unfinished` (a 500 at the endpoint) instead of returning a
     * target nobody recorded.
     */
    readonly bindJtiTarget: (
      input: LogoutJtiKey & { target: OktaRevocationTarget },
    ) => Effect.Effect<OktaRevocationTarget | null>;

    /**
     * Marks a pending identifier completed without an effect, for requests that were answered
     * definitively without a revocation (bad body, unknown user). An identifier another request has
     * bound a user to is left alone: only its revocation batch completes it.
     */
    readonly completeJti: (input: LogoutJtiKey) => Effect.Effect<void>;
  }
>()('@tarlane/web/IdpLogout') {
  /**
   * Logout operations over the dashboard database.
   */
  static readonly layer: Layer.Layer<IdpLogout, never, Database | Hashing | Ids> = Layer.effect(
    IdpLogout,
    Effect.gen(function* () {
      const database = yield* Database;
      const hashing = yield* Hashing;
      const ids = yield* Ids;
      const runtime: IdpLogoutRuntime = {
        database,
        hashing,
        ids,
        query: (operation, run) => database.query(operation, run).pipe(Effect.orDie),
      };
      return IdpLogout.of({
        ...makeLogoutRevocationHandlers(runtime),
        ...makeOktaLookupHandlers(runtime),
        ...makeLogoutReplayHandlers(runtime),
      });
    }),
  );
}

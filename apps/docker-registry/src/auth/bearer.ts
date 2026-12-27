import { extractBearerToken, maskTokenSecret, tokenPrefixForSecret } from '@tarlane/credentials';
import { generateTokenSecret, hashTokenSecret } from '@tarlane/credentials/effect';
import { Ids } from '@tarlane/crypto';
import {
  dockerBearerSessions,
  dockerCredentials,
  dockerRepositoryGrants,
  users,
} from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { DateTime, Effect, Schema } from 'effect';

import type { DockerAccess } from './scopes.ts';

import { DockerConfig } from '../runtime/config.ts';
import { nowSeconds } from '../runtime/time.ts';
import { parseJsonArrayEntries } from '../storage/json.ts';
import { isRequestAllowedByCidr } from './credentials.ts';
import { grantedAccessForScopes } from './scopes.ts';

/**
 * A repository grant the owner of a member credential holds.
 */
export type MemberRepositoryGrant = {
  /**
   * Repository covered by a repository grant; null for namespace grants.
   */
  repositoryName: string | null;

  /**
   * Namespace covered by a namespace grant; null for repository grants.
   */
  namespace: string | null;
};

/**
 * JSON-compatible token response fields returned by Docker token exchange.
 */
type IssuedBearerToken = {
  /**
   * The bearer token, in the `token` field Docker clients read.
   */
  token: string;

  /**
   * The same token, in the OAuth2 `access_token` field.
   */
  accessToken: string;

  /**
   * Token lifetime in seconds.
   */
  expiresIn: number;

  /**
   * RFC 3339 time the token was issued.
   */
  issuedAt: string;

  /**
   * Access entries the token grants.
   */
  access: Array<DockerAccess>;
};

/**
 * Identity of an authenticated bearer session.
 */
export type AuthenticatedBearer = {
  /**
   * Bearer session id.
   */
  id: string;

  /**
   * Id of the source credential the session was issued from.
   */
  credentialId: string;

  /**
   * Access entries stored with the session when it was issued.
   */
  access: Array<DockerAccess>;

  /**
   * Whether pushes and deletes are limited to the owner's repository grants. Only credentials owned
   * by an existing administrator are unrestricted; ownerless credentials and member-owned
   * credentials are restricted.
   */
  restricted: boolean;

  /**
   * Id of the user owning the credential, or null for ownerless credentials.
   */
  ownerUserId: string | null;
};

/**
 * Milliseconds in one second, to turn a token's second-based clock into a `Date`.
 */
const MS_PER_SECOND = 1000;

/**
 * Most live bearer sessions one credential holds. Clients request a token per repository and scope,
 * and a cluster or CI fleet shares one credential, so the cap is far above normal use: past it the
 * oldest live sessions are evicted, which fails the requests still using them.
 */
export const MAX_LIVE_BEARER_SESSIONS_PER_CREDENTIAL = 2000;

/**
 * Most expired or revoked bearer session rows kept per credential, so one credential cannot grow
 * `docker_bearer_sessions` without bound between two runs of the scheduled cleanup.
 */
export const MAX_ENDED_BEARER_SESSIONS_PER_CREDENTIAL = 64;

/**
 * Most sessions of each kind evicted in one token issuance batch, bounding per-request D1 work even
 * if a credential already holds a pre-existing backlog.
 */
const BEARER_SESSION_EVICTION_BATCH_SIZE = 200;

/**
 * Issues and persists a short-lived Docker bearer token.
 */
export const issueBearerToken = Effect.fn('issueBearerToken')(function* (
  credentialId: string,
  requestedScopes: Array<string>,
) {
  const database = yield* Database;
  const ids = yield* Ids;
  const { bearerTtlSeconds: ttl } = yield* DockerConfig;
  const token = yield* generateTokenSecret('dbr');
  const access = yield* grantedAccessForScopes(credentialId, requestedScopes);
  const now = yield* nowSeconds;
  const sessionId = `docker-bearer-${yield* ids.uuid}`;
  const tokenHash = yield* hashTokenSecret(token);

  yield* database.d1('dockerBearerSessions.insert', (d1) =>
    d1.batch([
      d1
        .prepare(
          `
            INSERT INTO docker_bearer_sessions (
              id,
              credential_id,
              token_prefix,
              token_hash,
              token_mask,
              access_json,
              expires_at,
              created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `,
        )
        .bind(
          sessionId,
          credentialId,
          tokenPrefixForSecret(token),
          tokenHash,
          maskTokenSecret(token),
          JSON.stringify(access),
          now + ttl,
          now,
        ),
      d1
        .prepare(
          `
            DELETE FROM docker_bearer_sessions
            WHERE id IN (
              SELECT id
              FROM docker_bearer_sessions
              WHERE credential_id = ? AND (revoked_at IS NOT NULL OR expires_at <= ?)
              ORDER BY expires_at DESC, created_at DESC, rowid DESC
              LIMIT ? OFFSET ?
            )
          `,
        )
        .bind(
          credentialId,
          now,
          BEARER_SESSION_EVICTION_BATCH_SIZE,
          MAX_ENDED_BEARER_SESSIONS_PER_CREDENTIAL,
        ),
      d1
        .prepare(
          `
            DELETE FROM docker_bearer_sessions
            WHERE id IN (
              SELECT id
              FROM docker_bearer_sessions
              WHERE credential_id = ? AND revoked_at IS NULL AND expires_at > ?
              ORDER BY expires_at DESC, created_at DESC, rowid DESC
              LIMIT ? OFFSET ?
            )
          `,
        )
        .bind(
          credentialId,
          now,
          BEARER_SESSION_EVICTION_BATCH_SIZE,
          MAX_LIVE_BEARER_SESSIONS_PER_CREDENTIAL,
        ),
    ]),
  );

  return {
    token,
    accessToken: token,
    expiresIn: ttl,
    issuedAt: DateTime.formatIso(DateTime.makeUnsafe(now * MS_PER_SECOND)),
    access,
  } satisfies IssuedBearerToken;
});

/**
 * Authenticates an `Authorization: Bearer` header against active sessions and source credentials.
 */
export const authenticateBearer = Effect.fn('authenticateBearer')(function* (
  authorization: string | null,
  request: Request,
) {
  const secret = extractBearerToken(authorization);
  if (secret === null || secret.length === 0) {
    return null;
  }

  const now = yield* nowSeconds;
  const row = yield* queryActiveBearerSession(secret, now);
  if (row === undefined || !isRequestAllowedByCidr(row.credentialCidrWhitelistJson, request)) {
    return null;
  }

  // Role is read at request time so demoting the owner applies to bearer
  // tokens that were already issued. Fail closed: only an existing admin owner
  // is unrestricted.
  return {
    id: row.id,
    credentialId: row.credentialId,
    access: parseAccess(row.accessJson),
    restricted: row.ownerUserId === null || row.ownerRole !== 'admin',
    ownerUserId: row.ownerUserId,
  } satisfies AuthenticatedBearer;
});

/**
 * Checks a bearer that authenticated earlier in the same request again, or returns null when its
 * credential or session was revoked, its credential expired, or its CIDR rules exclude the caller.
 *
 * The session's own expiry does not count: a layer can take longer to upload than a token lives,
 * and the token was valid when the request started. For the same reason a session row that was
 * evicted after it expired is not a revocation.
 */
export const reauthenticateBearer = Effect.fn('reauthenticateBearer')(function* (
  bearer: AuthenticatedBearer,
  request: Request,
) {
  const database = yield* Database;
  const now = yield* nowSeconds;
  const row = yield* database.query('dockerBearerSessions.reauthenticate', (db) =>
    Sql.first(
      {
        cidrWhitelistJson: dockerCredentials.fields.cidrWhitelistJson,
        ownerUserId: dockerCredentials.fields.ownerUserId,
        ownerRole: Schema.NullOr(users.fields.role),
      },
      db`SELECT "docker_credentials"."cidr_whitelist_json" AS "cidrWhitelistJson",
  "docker_credentials"."owner_user_id" AS "ownerUserId",
  "users"."role" AS "ownerRole"
FROM "docker_credentials"
LEFT JOIN "users" ON "docker_credentials"."owner_user_id" = "users"."id"
WHERE "docker_credentials"."id" = ${bearer.credentialId}
  AND "docker_credentials"."revoked_at" IS NULL
  AND ("docker_credentials"."expires_at" IS NULL OR "docker_credentials"."expires_at" > ${now})
  AND NOT EXISTS (
    SELECT 1 FROM "docker_bearer_sessions"
    WHERE "docker_bearer_sessions"."id" = ${bearer.id} AND "docker_bearer_sessions"."revoked_at" IS NOT NULL
  ) LIMIT ${1}`,
    ),
  );
  if (row === undefined || !isRequestAllowedByCidr(row.cidrWhitelistJson, request)) {
    return null;
  }

  return {
    ...bearer,
    restricted: row.ownerUserId === null || row.ownerRole !== 'admin',
    ownerUserId: row.ownerUserId,
  } satisfies AuthenticatedBearer;
});

/**
 * Loads the session and source credential rows for a bearer secret. Returns undefined when no
 * unrevoked, unexpired session and no unrevoked, unexpired credential match.
 */
const queryActiveBearerSession = Effect.fnUntraced(function* (secret: string, now: number) {
  const database = yield* Database;
  const tokenHash = yield* hashTokenSecret(secret);
  return yield* database.query('dockerBearerSessions.authenticate', (db) =>
    Sql.first(
      {
        id: dockerBearerSessions.fields.id,
        credentialId: dockerBearerSessions.fields.credentialId,
        accessJson: dockerBearerSessions.fields.accessJson,
        credentialRevokedAt: dockerCredentials.fields.revokedAt,
        credentialExpiresAt: dockerCredentials.fields.expiresAt,
        credentialCidrWhitelistJson: dockerCredentials.fields.cidrWhitelistJson,
        credentialKind: dockerCredentials.fields.kind,
        ownerUserId: dockerCredentials.fields.ownerUserId,
        ownerRole: Schema.NullOr(users.fields.role),
      },
      db`SELECT "docker_bearer_sessions"."id",
  "docker_bearer_sessions"."credential_id" AS "credentialId",
  "docker_bearer_sessions"."access_json" AS "accessJson",
  "docker_credentials"."revoked_at" AS "credentialRevokedAt",
  "docker_credentials"."expires_at" AS "credentialExpiresAt",
  "docker_credentials"."cidr_whitelist_json" AS "credentialCidrWhitelistJson",
  "docker_credentials"."kind" AS "credentialKind",
  "docker_credentials"."owner_user_id" AS "ownerUserId",
  "users"."role" AS "ownerRole"
FROM "docker_bearer_sessions"
INNER JOIN "docker_credentials" ON "docker_bearer_sessions"."credential_id" = "docker_credentials"."id"
LEFT JOIN "users" ON "docker_credentials"."owner_user_id" = "users"."id"
WHERE (("docker_bearer_sessions"."token_prefix" = ${tokenPrefixForSecret(secret)}) AND ("docker_bearer_sessions"."token_hash" = ${tokenHash}) AND ("docker_bearer_sessions"."revoked_at" IS NULL) AND ("docker_bearer_sessions"."expires_at" > ${now}) AND ("docker_credentials"."revoked_at" IS NULL) AND ((("docker_credentials"."expires_at" IS NULL) OR ("docker_credentials"."expires_at" > ${now})))) LIMIT ${1}`,
    ),
  );
});

/**
 * Loads the repository grants of a credential owner. Callers go through `RequestAuth.memberGrants`,
 * which asks at most once per request.
 */
export const queryMemberGrants = Effect.fn('queryMemberGrants')(function* (ownerUserId: string) {
  const database = yield* Database;
  const grants: Array<MemberRepositoryGrant> = yield* database.query(
    'dockerRepositoryGrants.forOwner',
    (db) =>
      Sql.rows(
        {
          repositoryName: dockerRepositoryGrants.fields.repositoryName,
          namespace: dockerRepositoryGrants.fields.namespace,
        },
        db`SELECT "docker_repository_grants"."repository_name" AS "repositoryName", "docker_repository_grants"."namespace"
FROM "docker_repository_grants"
WHERE "docker_repository_grants"."user_id" = ${ownerUserId}`,
      ),
  );
  return grants;
});

/**
 * Shape of one stored access entry. Action names are checked as strings only, as they always were;
 * the token endpoint is what limits them to known actions.
 */
const hasDockerAccessShape = Schema.is(
  Schema.Struct({
    /**
     * Scope entity kind: `repository` or `registry`.
     */
    type: Schema.Literals(['repository', 'registry']),

    /**
     * Repository name, or `catalog` for registry-level access.
     */
    name: Schema.String,

    /**
     * Granted action names for this scope entry.
     */
    actions: Schema.Array(Schema.String),
  }),
);

/**
 * Narrows a stored entry to the access shape; the cast to the action union is the same trust the
 * stored column has always had.
 */
function isDockerAccess(value: unknown): value is DockerAccess {
  return hasDockerAccessShape(value);
}

/**
 * Reads the access list stored with a bearer session, dropping malformed entries.
 */
function parseAccess(value: string): Array<DockerAccess> {
  return parseJsonArrayEntries(value, isDockerAccess);
}

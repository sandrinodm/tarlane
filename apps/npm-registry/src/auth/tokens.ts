import type { DatabaseError } from '@tarlane/db/d1';

import {
  extractBasicCredentials,
  extractBearerToken,
  tokenPrefixForSecret,
} from '@tarlane/credentials';
import { hashTokenSecret } from '@tarlane/credentials/effect';
import { Hashing } from '@tarlane/crypto';
import { packages, tokens, tokenScopes, users } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { isAddressAllowedByCidrJson } from '@tarlane/net';
import { BackgroundWork, runInBackground } from '@tarlane/workers';
import { Context, Effect, Option, Ref, Schema } from 'effect';

import type { AuthToken, OwnerGrants, PackageAction } from './token-types.ts';

import { RegistryError } from '../runtime/errors.ts';
import { unixSeconds } from '../runtime/time.ts';
import { ownerGrantAllows, ownerGrantRole, queryOwnerGrants } from './grants.ts';
import { isAdminToken, RequestAuth, tokenRequiresPublishGrant } from './token-types.ts';

export { ownerGrantAllows } from './grants.ts';
export { isAdminToken, RequestAuth } from './token-types.ts';
export type { AuthToken, OwnerGrants, PackageAction } from './token-types.ts';

/**
 * Minimum seconds between `last_used_at` writes for one token.
 */
const LAST_USED_THROTTLE_SECONDS = 5 * 60;

/**
 * Authenticates a raw bearer token against active, unexpired token rows.
 */
export const authenticateToken = Effect.fn('authenticateToken')(function* (secret: string) {
  const database = yield* Database;
  const tokenHash = yield* hashTokenSecret(secret);
  const tokenPrefix = tokenPrefixForSecret(secret);
  const now = yield* unixSeconds;
  const row: AuthToken | undefined = yield* database.query('tokens.authenticate', (db) =>
    Sql.first(
      {
        id: tokens.fields.id,
        name: tokens.fields.name,
        kind: tokens.fields.kind,
        readonly: tokens.fields.readonly,
        canRead: tokens.fields.canRead,
        canPublish: tokens.fields.canPublish,
        cidrWhitelistJson: tokens.fields.cidrWhitelistJson,
        ownerUserId: tokens.fields.ownerUserId,
        ownerRole: Schema.NullOr(users.fields.role),
        lastUsedAt: tokens.fields.lastUsedAt,
      },
      db`SELECT "npm_tokens"."id",
  "npm_tokens"."name",
  "npm_tokens"."kind",
  "npm_tokens"."readonly",
  "npm_tokens"."can_read" AS "canRead",
  "npm_tokens"."can_publish" AS "canPublish",
  "npm_tokens"."cidr_whitelist_json" AS "cidrWhitelistJson",
  "npm_tokens"."owner_user_id" AS "ownerUserId",
  "users"."role" AS "ownerRole",
  "npm_tokens"."last_used_at" AS "lastUsedAt"
FROM "npm_tokens"
LEFT JOIN "users" ON "users"."id" = "npm_tokens"."owner_user_id"
WHERE (("npm_tokens"."token_prefix" = ${tokenPrefix}) AND ("npm_tokens"."token_hash" = ${tokenHash}) AND ("npm_tokens"."revoked_at" IS NULL) AND ((("npm_tokens"."expires_at" IS NULL) OR ("npm_tokens"."expires_at" > ${now})))) LIMIT ${1}`,
    ),
  );
  return row ?? null;
});

/**
 * Loads a token by row id with its owner's role, without checking that it is still active. Used to
 * judge what a past actor was allowed to request, for example the token that staged a version.
 * Returns null when it is gone.
 */
export const loadTokenById = Effect.fn('loadTokenById')(function* (tokenId: string) {
  const database = yield* Database;
  const row: AuthToken | undefined = yield* database.query('tokens.byId', (db) =>
    Sql.first(
      {
        id: tokens.fields.id,
        name: tokens.fields.name,
        kind: tokens.fields.kind,
        readonly: tokens.fields.readonly,
        canRead: tokens.fields.canRead,
        canPublish: tokens.fields.canPublish,
        cidrWhitelistJson: tokens.fields.cidrWhitelistJson,
        ownerUserId: tokens.fields.ownerUserId,
        ownerRole: Schema.NullOr(users.fields.role),
        lastUsedAt: tokens.fields.lastUsedAt,
      },
      db`SELECT "npm_tokens"."id",
  "npm_tokens"."name",
  "npm_tokens"."kind",
  "npm_tokens"."readonly",
  "npm_tokens"."can_read" AS "canRead",
  "npm_tokens"."can_publish" AS "canPublish",
  "npm_tokens"."cidr_whitelist_json" AS "cidrWhitelistJson",
  "npm_tokens"."owner_user_id" AS "ownerUserId",
  "users"."role" AS "ownerRole",
  "npm_tokens"."last_used_at" AS "lastUsedAt"
FROM "npm_tokens"
LEFT JOIN "users" ON "users"."id" = "npm_tokens"."owner_user_id"
WHERE "npm_tokens"."id" = ${tokenId} LIMIT ${1}`,
    ),
  );
  return row ?? null;
});

/**
 * Verifies the request bearer/basic token against active, unexpired token rows and CIDR policy
 * without recording a `last_used_at` touch.
 */
const verifyRequestToken = Effect.fnUntraced(function* (request: Request) {
  const secret = extractRegistrySecret(request.headers.get('Authorization'));
  const token = secret === null ? null : yield* authenticateToken(secret);
  return token !== null && isRequestAllowedByCidr(token, request) ? token : null;
});

/**
 * Authenticates a request and enforces any CIDR policy on the token.
 *
 * Every call hashes the secret and queries D1; route code goes through
 * {@link authenticateIncomingRequest}, which does that once per request.
 */
export const authenticateRequest = Effect.fn('authenticateRequest')(function* (request: Request) {
  const allowed = yield* verifyRequestToken(request);
  if (allowed !== null) {
    yield* recordTokenUse(allowed);
  }

  return allowed;
});

/**
 * Records a successful token use in `last_used_at`, at most once per five minutes per token. The
 * write runs as background work when the request has an execution context, and failures are logged
 * instead of failing the request.
 */
const recordTokenUse = Effect.fnUntraced(function* (token: AuthToken) {
  const now = yield* unixSeconds;
  if (token.lastUsedAt !== null && token.lastUsedAt > now - LAST_USED_THROTTLE_SECONDS) {
    return;
  }

  const database = yield* Database;
  const update = database
    .query(
      'tokens.touchLastUsed',
      (db) =>
        db`UPDATE "npm_tokens" SET "last_used_at" = ${now}
WHERE (("npm_tokens"."id" = ${token.id}) AND ((("npm_tokens"."last_used_at" IS NULL) OR ("npm_tokens"."last_used_at" < ${now - LAST_USED_THROTTLE_SECONDS}))))`,
    )
    .pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning('failed to record token last use', cause).pipe(
          Effect.annotateLogs({ event: 'npm.token.last_used.failed', tokenId: token.id }),
        ),
      ),
    );
  const background = yield* Effect.serviceOption(BackgroundWork);
  if (Option.isNone(background)) {
    yield* update;
    return;
  }

  yield* runInBackground(update).pipe(Effect.provideService(BackgroundWork, background.value));
});

/**
 * Reads the registry token from an Authorization header.
 *
 * Npm and pnpm send `Bearer <token>` for `_authToken`. Clients configured with `_auth` or
 * `username`/`_password` (Yarn 1, some CI images, Maven-style tooling) send `Basic
 * base64(user:secret)`; the password is the token and the username is ignored.
 */
function extractRegistrySecret(authorization: string | null): string | null {
  return (
    extractBearerToken(authorization) ?? extractBasicCredentials(authorization)?.password ?? null
  );
}

/**
 * Authenticates the incoming request, or returns null for anonymous callers. The lookup runs once
 * per request, however many gates and handlers ask.
 */
export const authenticateIncomingRequest = RequestAuth.use((auth) => auth.token);

/**
 * Requires a valid registry token on the incoming request.
 *
 * Fails with the npm `E_AUTH_REQUIRED` envelope when the bearer token is missing, unknown, expired,
 * revoked, or outside its CIDR allow-list.
 */
export const requireToken = Effect.gen(function* () {
  const token = yield* authenticateIncomingRequest;
  if (token === null) {
    return yield* RegistryError.unauthorized();
  }

  return token;
});

/**
 * Re-authenticates the incoming request against D1, clearing cached per-request token and
 * owner-grant lookups so write handlers re-check revocation, expiry, role demotion, and grant
 * removal after reading a streaming body.
 */
export const requireFreshToken = Effect.gen(function* () {
  const token = yield* RequestAuth.use((auth) => auth.refresh);
  if (token === null) {
    return yield* RegistryError.unauthorized();
  }

  return token;
});

/**
 * Checks whether a token can read metadata and tarballs for a package.
 */
export function canReadPackage(
  token: AuthToken,
  packageName: string,
  scope: string | null,
): Effect.Effect<boolean, DatabaseError, Database> {
  if (token.canRead !== 1) {
    return Effect.succeed(false);
  }

  if (token.kind === 'admin') {
    return Effect.succeed(true);
  }

  return canScopedTokenPerform(token, packageName, scope, 'read');
}

/**
 * Checks whether a token can publish a new version for a package.
 */
export function canPublishPackage(
  token: AuthToken,
  packageName: string,
  scope: string | null,
): Effect.Effect<boolean, DatabaseError, Database> {
  if (token.canPublish !== 1) {
    return Effect.succeed(false);
  }

  if (token.kind === 'admin') {
    return Effect.succeed(true);
  }

  return canScopedTokenPerform(token, packageName, scope, 'publish').pipe(
    Effect.flatMap((scoped) =>
      scoped ? ownerGrantAllows(token, packageName, scope) : Effect.succeed(false),
    ),
  );
}

/**
 * Builds the {@link RequestAuth} of one request.
 *
 * The returned effects carry the services captured here, so callers need no more than the service
 * itself. Results are remembered only when the lookup succeeded.
 *
 * It is `Effect.fnUntraced` on purpose: it runs once for every request, inside the request's span,
 * and a span of its own would only add a level to each trace.
 */
export const makeRequestAuth = Effect.fnUntraced(function* (request: Request) {
  const services = Context.pick(
    Database,
    Hashing,
    BackgroundWork,
  )(yield* Effect.context<Database | Hashing>());
  const tokenResult = yield* Ref.make(Option.none<AuthToken | null>());
  const grantsResult = yield* Ref.make<ReadonlyMap<AuthToken, OwnerGrants>>(new Map());

  const token = Effect.gen(function* () {
    const known = yield* Ref.get(tokenResult);
    if (Option.isSome(known)) {
      return known.value;
    }

    const found = yield* authenticateRequest(request);
    yield* Ref.set(tokenResult, Option.some(found));
    return found;
  }).pipe(Effect.provideContext(services));

  /**
   * Loads a token owner's grants once per token object.
   */
  const ownerGrants = (owner: AuthToken) =>
    Effect.gen(function* () {
      const known = (yield* Ref.get(grantsResult)).get(owner);
      if (known !== undefined) {
        return known;
      }

      const grants = yield* queryOwnerGrants(owner);
      yield* Ref.update(grantsResult, (current) => new Map(current).set(owner, grants));
      return grants;
    }).pipe(Effect.provideContext(services));

  const refresh = Effect.gen(function* () {
    yield* Ref.set(tokenResult, Option.none());
    yield* Ref.set(grantsResult, new Map());
    const found = yield* verifyRequestToken(request);
    yield* Ref.set(tokenResult, Option.some(found));
    return found;
  }).pipe(Effect.provideContext(services));
  return RequestAuth.of({ token, ownerGrants, refresh });
});

/**
 * Checks whether a token may own a package: change its publish (mfa) policy and create trusted
 * publishers. Administrator tokens qualify, as do member tokens whose owner holds an owner grant
 * covering the package. Either way the token's own scopes must still allow managing the package.
 */
export const canOwnPackage = Effect.fn('canOwnPackage')(function* (
  token: AuthToken,
  packageName: string,
  scope: string | null,
) {
  const owns =
    isAdminToken(token) ||
    (tokenRequiresPublishGrant(token) &&
      (yield* ownerGrantRole(token, packageName, scope)) === 'owner');
  return owns && (yield* canPerformPackageAction(token, packageName, scope, 'manage'));
});

/**
 * Builds the 403 for a denied package action: a grant-specific message when the token's owner lacks
 * a covering publish grant, otherwise the fallback.
 */
export const forbiddenPackageAction = Effect.fn('forbiddenPackageAction')(function* (
  token: AuthToken,
  packageName: string,
  scope: string | null,
  fallback: string,
) {
  const missingGrant = !(yield* ownerGrantAllows(token, packageName, scope));
  return yield* RegistryError.forbidden(
    missingGrant
      ? `your account does not have publish access to ${packageName}; ` +
          'ask an owner or administrator to grant it'
      : fallback,
  );
});

/**
 * Token scope action granted to trusted publishing sessions for each package action they may
 * perform, following npm's trusted publisher permissions.
 */
const OIDC_SESSION_ACTION_SCOPES = {
  /**
   * Granted by `createPackage`.
   */
  publish: 'publish',

  /**
   * Granted by `createStagedPackage`.
   */
  stage: 'stage',

  /**
   * Granted by `manageDistTags`.
   */
  dist_tag: 'dist_tag',
} as const;

/**
 * Checks whether a token may perform a write action on a package.
 *
 * Trusted publishing sessions only get the actions their trusted publisher configuration permits
 * (`createPackage`, `createStagedPackage`, `manageDistTags`) and can never unpublish, deprecate, or
 * change access. Other tokens need publish rights for the package. Direct publishing also honours
 * the package's `npm access set mfa` policy.
 */
export const canPerformPackageAction = Effect.fn('canPerformPackageAction')(function* (
  token: AuthToken,
  packageName: string,
  scope: string | null,
  action: PackageAction,
) {
  if (token.canPublish !== 1) {
    return false;
  }

  if (token.kind === 'oidc_session') {
    return action === 'manage'
      ? false
      : yield* canScopedTokenPerform(token, packageName, scope, OIDC_SESSION_ACTION_SCOPES[action]);
  }

  if (!(yield* canPublishPackage(token, packageName, scope))) {
    return false;
  }

  // Staging is allowed under the policy: a staged version only goes live once
  // someone approves it, which is npm's 2FA-free path to publishing.
  return action === 'publish' ? yield* publishPolicyAllows(token, packageName) : true;
});

/**
 * Applies the package publish policy set by `npm access set mfa=...`.
 *
 * This registry has no interactive 2FA. `mfa=publish` therefore means only trusted publishing may
 * publish; `mfa=automation` additionally lets automation tokens publish.
 */
export const publishPolicyAllows = Effect.fnUntraced(function* (
  token: AuthToken,
  packageName: string,
) {
  const database = yield* Database;
  const policy = yield* database.query('packages.publishPolicy', (db) =>
    Sql.first(
      {
        publishRequiresTfa: packages.fields.publishRequiresTfa,
        automationTokenOverridesTfa: packages.fields.automationTokenOverridesTfa,
      },
      db`SELECT "npm_packages"."publish_requires_tfa" AS "publishRequiresTfa", "npm_packages"."automation_token_overrides_tfa" AS "automationTokenOverridesTfa"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageName} LIMIT ${1}`,
    ),
  );
  if (policy === undefined || policy.publishRequiresTfa !== 1) {
    return true;
  }

  return policy.automationTokenOverridesTfa === 1 && token.kind === 'automation';
});

/**
 * Checks whether a scoped token has a matching package or scope grant.
 */
function canScopedTokenPerform(
  token: AuthToken,
  packageName: string,
  scope: string | null,
  action: 'read' | 'publish' | 'stage' | 'dist_tag',
): Effect.Effect<boolean, DatabaseError, Database> {
  return Database.use((database) =>
    database.query('tokenScopes.find', (db) =>
      Sql.first(
        { tokenId: tokenScopes.fields.tokenId },
        db`SELECT "npm_token_scopes"."token_id" AS "tokenId"
FROM "npm_token_scopes"
WHERE (("npm_token_scopes"."token_id" = ${token.id}) AND ("npm_token_scopes"."action" = ${action}) AND (${Sql.or(
          Sql.and(
            sql`"npm_token_scopes"."entity" = ${'package'}`,
            sql`"npm_token_scopes"."target" IN ${Sql.list([packageName, '*'])}`,
          ),
          scope === null
            ? undefined
            : Sql.and(
                sql`"npm_token_scopes"."entity" = ${'scope'}`,
                sql`"npm_token_scopes"."target" = ${scope}`,
              ),
        )})) LIMIT ${1}`,
      ),
    ),
  ).pipe(Effect.map((row) => row !== undefined));
}

/**
 * Checks whether the request source IP satisfies token CIDR restrictions.
 */
function isRequestAllowedByCidr(token: AuthToken, request: Request): boolean {
  return isAddressAllowedByCidrJson(
    request.headers.get('CF-Connecting-IP'),
    token.cidrWhitelistJson,
  );
}

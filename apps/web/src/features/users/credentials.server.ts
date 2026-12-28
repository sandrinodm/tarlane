import {
  assertActiveNpmTokenQuota,
  insertNpmTokenGuarded,
} from '@/features/tokens/npm/operations.server.ts';
import { requireAdminOrSelf, requireAdminRole } from '@/server/auth/roles.server.ts';
import { credentialId, duplicateIssuance } from '@/server/issuance.server.ts';
import { decodeInput } from '@/server/runtime/bridge.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { AuditLogs } from '@/server/services/audit-logs.service.ts';
import { PublishGrants } from '@/server/services/publish-grants.service.ts';
import { nowSeconds } from '@/server/utils.server.ts';
import { maskTokenSecret, tokenPrefixForSecret } from '@tarlane/credentials';
import { generateTokenSecret, hashTokenSecret } from '@tarlane/credentials/effect';
import { tokens, userIdentities, userSessions } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { Effect } from 'effect';

import type { TokenCreateResult } from './model.ts';

import {
  assertUserExists,
  CreateUserTokenSchema,
  optionalUserText,
  RevokeSessionSchema,
  RevokeUserTokenSchema,
  UnlinkUserIdentitySchema,
  userNotFound,
} from './queries.server.ts';

/**
 * Seconds in one day, for converting a token lifetime given in days.
 */
const SECONDS_PER_DAY = 24 * 60 * 60;

/**
 * Revokes a dashboard browser session by its non-secret row id.
 *
 * Members may sign out only their own sessions: the session is read first, then the
 * administrator-or-self check, then the delete and the audit row.
 */
export const revokeUserSessionHandler = Effect.fn('users.revokeUserSessionHandler')(function* (
  input: unknown,
) {
  const data = yield* decodeInput(RevokeSessionSchema)(input);
  const user = yield* (yield* CurrentUser).required;
  const session = yield* db('userSessions.findOwner', (client) =>
    Sql.first(
      { userId: userSessions.fields.userId },
      client`SELECT "user_sessions"."user_id" AS "userId"
FROM "user_sessions"
WHERE "user_sessions"."id" = ${data.sessionId}`,
    ),
  );
  // Members may sign out only their own sessions.
  yield* requireAdminOrSelf(user, session?.userId ?? '');
  yield* db(
    'userSessions.delete',
    (client) =>
      client`DELETE FROM "user_sessions"
WHERE "user_sessions"."id" = ${data.sessionId}`,
  );
  if (session !== undefined) {
    yield* (yield* AuditLogs).write({
      eventType: 'user.session.revoke',
      actor: { userId: user.id, label: user.email },
      targetType: 'session',
      targetId: data.sessionId,
      payload: { userId: session.userId },
    });
  }

  return { ok: true };
});

/**
 * Unlinks one sign-in identity from its user and revokes active browser sessions authenticated
 * through that identity in one atomic batch. Administrators only. The user can then sign in with a
 * different account of that provider, which links as their new identity for it.
 */
export const unlinkUserIdentityHandler = Effect.fn('users.unlinkUserIdentityHandler')(function* (
  input: unknown,
) {
  const data = yield* decodeInput(UnlinkUserIdentitySchema)(input);
  const operator = yield* (yield* CurrentUser).admin;
  const identity = yield* db('userIdentities.find', (client) =>
    Sql.first(
      {
        id: userIdentities.fields.id,
        userId: userIdentities.fields.userId,
        provider: userIdentities.fields.provider,
        providerSubject: userIdentities.fields.providerSubject,
      },
      client`SELECT "user_identities"."id", "user_identities"."user_id" AS "userId", "user_identities"."provider", "user_identities"."provider_subject" AS "providerSubject"
FROM "user_identities"
WHERE "user_identities"."id" = ${data.identityId}`,
    ),
  );
  if (identity === undefined) {
    return yield* userNotFound('Sign-in identity was not found');
  }

  yield* db('userIdentities.unlinkBatch', (client) =>
    Sql.batch(client, [
      client`DELETE FROM "user_sessions"
WHERE "user_sessions"."user_id" = ${identity.userId}
  AND "user_sessions"."login_provider" = ${identity.provider}
  AND "user_sessions"."provider_subject" = ${identity.providerSubject}`,
      client`DELETE FROM "user_identities"
WHERE "user_identities"."id" = ${identity.id}`,
    ]),
  );
  yield* (yield* AuditLogs).write({
    eventType: 'user.identity.unlink',
    actor: { userId: operator.id, label: operator.email },
    targetType: 'user',
    targetId: identity.userId,
    payload: { identityId: identity.id, provider: identity.provider, user: identity.userId },
  });

  return { ok: true };
});

/**
 * Revokes a registry token that belongs to a selected user.
 */
export const revokeUserTokenHandler = Effect.fn('users.revokeUserTokenHandler')(function* (
  input: unknown,
) {
  const data = yield* decodeInput(RevokeUserTokenSchema)(input);
  const user = yield* (yield* CurrentUser).required;
  yield* requireAdminOrSelf(user, data.userId);
  yield* assertUserExists(data.userId);
  const token = yield* db('tokens.findOwner', (client) =>
    Sql.first(
      { id: tokens.fields.id, ownerUserId: tokens.fields.ownerUserId },
      client`SELECT "npm_tokens"."id", "npm_tokens"."owner_user_id" AS "ownerUserId"
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${data.tokenId}`,
    ),
  );
  if (token === undefined || token.ownerUserId !== data.userId) {
    return yield* userNotFound('User-owned registry token was not found');
  }

  const now = yield* nowSeconds;
  const revoked = yield* db('tokens.revoke', (client) =>
    Sql.rows(
      { id: tokens.fields.id },
      client`UPDATE "npm_tokens" SET "revoked_at" = ${now}, "updated_at" = ${now}
WHERE "npm_tokens"."id" = ${data.tokenId} AND "npm_tokens"."revoked_at" IS NULL
RETURNING "id"`,
    ),
  );
  if (revoked.length > 0) {
    yield* (yield* AuditLogs).write({
      eventType: 'npm.token.revoke',
      actor: { userId: user.id, label: user.email },
      targetType: 'token',
      targetId: data.tokenId,
      payload: { ownerUserId: data.userId },
      now,
    });
  }

  return { ok: true };
});

/**
 * Generates a registry automation token for a selected user context.
 *
 * Members may only mint publish tokens for packages their grants cover; registry-wide is
 * administrator-only. The checks run in this order before anything is written:
 * administrator-or-self, grant coverage, user exists.
 */
export const createUserTokenHandler = Effect.fn('users.createUserTokenHandler')(function* (
  input: unknown,
) {
  const data = yield* decodeInput(CreateUserTokenSchema)(input);
  const user = yield* (yield* CurrentUser).required;
  yield* requireAdminOrSelf(user, data.userId);
  // Members may only mint publish tokens for packages their grants cover.
  // Registry-wide is administrator-only.
  if (!data.readonly && user.role !== 'admin') {
    const target = optionalUserText(data.packageTarget)?.toLowerCase() ?? null;
    if (target === null) {
      yield* requireAdminRole(user);
    }

    yield* (yield* PublishGrants).assertMemberCanPublishTo(user.id, {
      scopeType: 'package',
      scopeTarget: target,
    });
  }

  yield* assertUserExists(data.userId);

  const now = yield* nowSeconds;
  const secret = yield* generateTokenSecret('npm');
  const id = yield* credentialId('tok', user.id, data.issuanceId);
  const description = optionalUserText(data.description);
  // Npm package names are lowercase; normalize before storing or comparing against grants.
  const packageTarget = optionalUserText(data.packageTarget)?.toLowerCase() ?? null;
  const expiresAt = data.expiresInDays === null ? null : now + data.expiresInDays * SECONDS_PER_DAY;
  yield* assertActiveNpmTokenQuota(data.userId, id, now);
  const tokenHash = yield* hashTokenSecret(secret);
  const grants = data.readonly ? (['read'] as const) : (['read', 'publish'] as const);
  const inserted = yield* insertNpmTokenGuarded({
    record: {
      id,
      name: data.name.trim(),
      description,
      tokenPrefix: tokenPrefixForSecret(secret),
      tokenHash,
      tokenMask: maskTokenSecret(secret),
      ownerUserId: data.userId,
      kind: 'automation',
      readonly: data.readonly ? 1 : 0,
      canRead: 1,
      canPublish: data.readonly ? 0 : 1,
      bypass2fa: 0,
      cidrWhitelistJson: '[]',
      expiresAt,
      createdAt: now,
      updatedAt: now,
    },
    scopes: grants.map((action) => ({ action, entity: 'package', target: packageTarget ?? '*' })),
    actor: user,
    auditPayload: {
      ownerUserId: data.userId,
      name: data.name.trim(),
      readonly: data.readonly,
      packageTarget,
      expiresAt,
    },
  });
  if (!inserted) {
    return yield* duplicateIssuance();
  }

  return { id, secret, mask: maskTokenSecret(secret) } satisfies TokenCreateResult;
});

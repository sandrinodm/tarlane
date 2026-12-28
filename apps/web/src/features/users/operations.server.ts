import { requireAdminOrSelf, requireAdminRole } from '@/server/auth/roles.server.ts';
import { prefixedId } from '@/server/ids.server.ts';
import { decodeInput } from '@/server/runtime/bridge.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { WebError } from '@/server/runtime/errors.server.ts';
import {
  AuditLogs,
  buildAuditStatement,
  insertAuditRowUnlessUserExists,
} from '@/server/services/audit-logs.service.ts';
import { DockerGrants } from '@/server/services/docker-repository-grants.service.ts';
import { buildGrantAuditRow, PublishGrants } from '@/server/services/publish-grants.service.ts';
import { nowSeconds } from '@/server/utils.server.ts';
import { users } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect } from 'effect';

import {
  createUserTokenHandler,
  revokeUserSessionHandler,
  revokeUserTokenHandler,
  unlinkUserIdentityHandler,
} from './credentials.server.ts';
import {
  canonicalEmail,
  countOtherAdmins,
  CreateUserSchema,
  DeleteUserSchema,
  emailTaken,
  keepsAnotherAdmin,
  LAST_ADMIN_MESSAGE,
  loadUserForAudit,
  optionalUserText,
  SOLE_ADMIN_EMAIL_MESSAGE,
  UpdateUserProfileSchema,
  UpdateUserRoleSchema,
  USER_NOT_FOUND_MESSAGE,
  userNotFound,
} from './queries.server.ts';
import { getUserDetailHandler, getUserManagementHandler } from './reads.server.ts';

export {
  createUserTokenHandler,
  getUserDetailHandler,
  getUserManagementHandler,
  revokeUserSessionHandler,
  revokeUserTokenHandler,
  unlinkUserIdentityHandler,
};

/**
 * Creates a user allowlist entry. Administrators only.
 */
export const createUserHandler = Effect.fn('users.createUserHandler')(function* (input: unknown) {
  const data = yield* decodeInput(CreateUserSchema)(input);
  const user = yield* (yield* CurrentUser).admin;
  const now = yield* nowSeconds;
  const id = yield* prefixedId('usr');
  const email = canonicalEmail(data.email);
  const displayName = optionalUserText(data.displayName);
  const eventId = yield* prefixedId('evt');
  yield* (yield* Database)
    .query('users.insertBatch', (client) =>
      Sql.batch(client, [
        client`INSERT INTO "users" ${client.insert({
          id,
          email,
          displayName,
          role: data.role,
          createdAt: now,
          updatedAt: now,
        })}`,
        buildAuditStatement(client, {
          id: eventId,
          eventType: 'user.create',
          actor: { userId: user.id, label: user.email },
          targetType: 'user',
          targetId: id,
          payload: { email, displayName, role: data.role },
          now,
        }),
      ]),
    )
    .pipe(Effect.catchTag('DatabaseError', emailTaken));

  return { id };
});

/**
 * Updates a user's profile fields.
 *
 * Administrators can edit anyone; members only their own display name. The email decides which
 * provider identity can sign in as the row, so changing it needs the administrator check, after the
 * user has been read. The email of the only administrator cannot change, because the change ends
 * their sessions and a wrong address would lock everyone out.
 */
export const updateUserProfileHandler = Effect.fn('users.updateUserProfileHandler')(function* (
  input: unknown,
) {
  const data = yield* decodeInput(UpdateUserProfileSchema)(input);
  const user = yield* (yield* CurrentUser).required;
  yield* requireAdminOrSelf(user, data.userId);
  const previous = yield* loadUserForAudit(data.userId);
  if (previous === undefined) {
    return yield* userNotFound(USER_NOT_FOUND_MESSAGE);
  }

  const email = canonicalEmail(data.email);
  const emailChanged = email !== previous.email;
  // The email decides which provider identity can sign in as this row, so
  // only administrators may change it.
  if (emailChanged) {
    yield* requireAdminRole(user);
  }

  const displayName = optionalUserText(data.displayName);
  const now = yield* nowSeconds;
  if (emailChanged) {
    // Changing the allowlisted email revokes active sessions and unlinks stale provider identities
    // atomically so the previous email holder cannot retain access and Okta email-based Universal
    // Logout cannot miss or collide on stale identity rows. That would also sign out a sole
    // administrator, with nobody left to correct a mistyped address, so the update requires another
    // administrator and the revocations apply only once the new email is stored. They repeat the
    // administrator check, because a concurrent edit may have stored the same email already.
    const emailStored = sql`EXISTS (SELECT 1 FROM "users" WHERE ${Sql.and(sql`"users"."id" = ${data.userId}`, sql`"users"."email" = ${email}`, keepsAnotherAdmin(data.userId))})`;
    const [updated] = yield* (yield* Database)
      .query('users.updateProfileEmailBatch', (client) =>
        Sql.batch(client, [
          Sql.rows(
            { id: users.fields.id },
            client`UPDATE "users" SET "email" = ${email}, "display_name" = ${displayName}, "updated_at" = ${now}
WHERE ${Sql.and(sql`"users"."id" = ${data.userId}`, keepsAnotherAdmin(data.userId))}
RETURNING "id"`,
          ),
          client`DELETE FROM "user_sessions"
WHERE ${Sql.and(sql`"user_sessions"."user_id" = ${data.userId}`, emailStored)}`,
          client`DELETE FROM "user_identities"
WHERE ${Sql.and(sql`"user_identities"."user_id" = ${data.userId}`, emailStored)}`,
        ]),
      )
      .pipe(Effect.catchTag('DatabaseError', emailTaken));
    if (updated.length === 0) {
      return (yield* loadUserForAudit(data.userId)) === undefined
        ? yield* userNotFound(USER_NOT_FOUND_MESSAGE)
        : yield* new WebError({ reason: 'conflict', message: SOLE_ADMIN_EMAIL_MESSAGE });
    }
  } else {
    // Do not write `email` when unchanged so a member saving their display name cannot race and
    // overwrite a concurrent administrator email change.
    yield* db(
      'users.updateProfile',
      (client) =>
        client`UPDATE "users" SET "display_name" = ${displayName}, "updated_at" = ${now}
WHERE "users"."id" = ${data.userId}`,
    );
  }

  yield* (yield* AuditLogs).write({
    eventType: 'user.update',
    actor: { userId: user.id, label: user.email },
    targetType: 'user',
    targetId: data.userId,
    payload: {
      previous,
      next: { email, displayName },
    },
    now,
  });

  return { ok: true };
});

/**
 * Changes a user's dashboard role. Administrators cannot change their own role, so the workspace
 * always keeps at least one administrator.
 */
export const updateUserRoleHandler = Effect.fn('users.updateUserRoleHandler')(function* (
  input: unknown,
) {
  const data = yield* decodeInput(UpdateUserRoleSchema)(input);
  const operator = yield* (yield* CurrentUser).admin;
  if (operator.id === data.userId) {
    return yield* new WebError({
      reason: 'forbidden',
      message: 'You cannot change your own role. Ask another administrator.',
    });
  }

  const now = yield* nowSeconds;
  const eventId = yield* prefixedId('evt');
  // Holds only while the stored role differs and the change is allowed. Sessions and the audit event
  // are written first, because the update makes it false. The last-administrator guard is part of
  // it, so concurrent demotions cannot both succeed.
  const willChange = Sql.and(
    sql`"users"."id" = ${data.userId}`,
    sql`"users"."role" <> ${data.role}`,
    data.role === 'admin' ? undefined : keepsAnotherAdmin(data.userId),
  );
  // Any role change ends active browser sessions, and demotion to member revokes user-owned
  // kind='admin' npm tokens so elevated privileges do not persist.
  const [updated] = yield* db('users.updateRole', (client) =>
    Sql.batch(client, [
      Sql.rows(
        { id: users.fields.id },
        client`SELECT "users"."id" FROM "users" WHERE ${willChange}`,
      ),
      client`DELETE FROM "user_sessions"
WHERE "user_sessions"."user_id" = ${data.userId}
  AND EXISTS (SELECT 1 FROM "users" WHERE ${willChange})`,
      buildAuditStatement(
        client,
        {
          id: eventId,
          eventType: 'user.role.update',
          actor: { userId: operator.id, label: operator.email },
          targetType: 'user',
          targetId: data.userId,
          // There are two roles, so a role that changes was the other one.
          payload: { previous: data.role === 'admin' ? 'member' : 'admin', next: data.role },
          now,
        },
        sql`EXISTS (SELECT 1 FROM "users" WHERE ${willChange})`,
      ),
      client`UPDATE "users" SET "role" = ${data.role}, "updated_at" = ${now}
WHERE ${willChange}`,
      ...(data.role === 'member'
        ? [
            client`UPDATE "npm_tokens" SET "revoked_at" = ${now}, "updated_at" = ${now}
WHERE "npm_tokens"."owner_user_id" = ${data.userId}
  AND "npm_tokens"."kind" = ${'admin'}
  AND "npm_tokens"."revoked_at" IS NULL
  AND EXISTS (SELECT 1 FROM "users" WHERE "users"."id" = ${data.userId} AND "users"."role" = ${'member'})`,
          ]
        : []),
    ]),
  );
  if (updated.length === 0) {
    const stored = yield* db('users.findRole', (client) =>
      Sql.first(
        { role: users.fields.role },
        client`SELECT "users"."role"
FROM "users"
WHERE "users"."id" = ${data.userId}`,
      ),
    );
    if (stored === undefined) {
      return yield* userNotFound(USER_NOT_FOUND_MESSAGE);
    }

    if (stored.role !== data.role) {
      return yield* new WebError({ reason: 'conflict', message: LAST_ADMIN_MESSAGE });
    }
  }

  return { ok: true };
});

/**
 * Deletes a user allowlist entry. Administrators only.
 *
 * The delete and the audit rows for the grants that disappear with the user are one D1 batch, and
 * every grant row is conditional on the user being gone, so a refused delete leaves no trail.
 */
export const deleteUserHandler = Effect.fn('users.deleteUserHandler')(function* (input: unknown) {
  const data = yield* decodeInput(DeleteUserSchema)(input);
  const operator = yield* (yield* CurrentUser).admin;
  if (operator.id === data.userId) {
    return yield* new WebError({
      reason: 'forbidden',
      message: 'You cannot delete your own user from the active session.',
    });
  }

  const previous = yield* loadUserForAudit(data.userId);
  if (previous === undefined) {
    return yield* userNotFound(USER_NOT_FOUND_MESSAGE);
  }

  const target = yield* db('users.findRole', (client) =>
    Sql.first(
      { role: users.fields.role },
      client`SELECT "users"."role"
FROM "users"
WHERE "users"."id" = ${data.userId}`,
    ),
  );
  if (target?.role === 'admin' && (yield* countOtherAdmins(data.userId)) === 0) {
    return yield* new WebError({ reason: 'conflict', message: LAST_ADMIN_MESSAGE });
  }

  // Grants disappear with the user through the foreign key cascade; record each one first.
  const grants = yield* (yield* PublishGrants).loadGrantsForAudit(
    sql`"npm_publish_grants"."user_id" = ${data.userId}`,
  );
  const now = yield* nowSeconds;
  const actor = { userId: operator.id, label: operator.email };
  const dockerAuditRows = yield* (yield* DockerGrants).loadDeletionAuditRows(data.userId, {
    actor,
    now,
  });
  const grantEvents = yield* Effect.forEach(
    grants,
    (grant) => Effect.map(prefixedId('evt'), (id) => ({ id, grant })),
    {
      concurrency: 1,
    },
  );
  const database = yield* Database;
  // Every grant audit row is conditional on the user being gone, so a refused
  // delete leaves no trail.
  yield* database
    .query('users.deleteBatch', (client) =>
      Sql.batch(client, [
        client`DELETE FROM "users"
WHERE ${Sql.and(sql`"users"."id" = ${data.userId}`, keepsAnotherAdmin(data.userId))}`,
        ...grantEvents.map(({ id, grant }) =>
          insertAuditRowUnlessUserExists(
            client,
            buildGrantAuditRow({
              id,
              eventType: 'npm.publish_grant.delete',
              actor,
              grant,
              extraPayload: { reason: 'user_deleted' },
              now,
            }),
            data.userId,
          ),
        ),
        ...dockerAuditRows.map((row) => insertAuditRowUnlessUserExists(client, row, data.userId)),
      ]),
    )
    .pipe(Effect.orDie);
  if ((yield* loadUserForAudit(data.userId)) !== undefined) {
    return yield* new WebError({ reason: 'conflict', message: LAST_ADMIN_MESSAGE });
  }

  yield* (yield* AuditLogs).write({
    eventType: 'user.delete',
    actor,
    targetType: 'user',
    targetId: data.userId,
    payload: {
      ...previous,
      cascades: [
        'identities',
        'sessions',
        'tokens',
        'docker_credentials',
        'publish_grants',
        'docker_repository_grants',
      ],
    },
  });

  return { ok: true };
});

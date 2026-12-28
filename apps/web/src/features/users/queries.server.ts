import type { DatabaseError } from '@tarlane/db/d1';

import { PACKAGE_NAME_PATTERN } from '@/features/tokens/npm/operations.server.ts';
import { INPUT_LIMITS } from '@/input-limits.ts';
import { IssuanceId } from '@/server/issuance.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { WebError } from '@/server/runtime/errors.server.ts';
import { maxLengthCheck } from '@/shared/form-schemas.ts';
import { userRoles, users } from '@tarlane/db';
import { isUniqueConstraintViolation } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Schema, SchemaGetter } from 'effect';

import type { UserSession } from './model.ts';

/**
 * Message returned when a change would leave the workspace without an administrator.
 */
export const LAST_ADMIN_MESSAGE =
  'At least one administrator must remain. Promote another user first.';

/**
 * Message returned when the only administrator changes their own email.
 */
export const SOLE_ADMIN_EMAIL_MESSAGE =
  'Changing your email signs you out. Promote another administrator first, so someone can correct the address.';

/**
 * Message shown when a user does not exist.
 */
export const USER_NOT_FOUND_MESSAGE = 'User was not found';

/**
 * Turns a unique constraint violation on the email column into a message for the form. Any other
 * database failure stays a defect.
 */
export const emailTaken = (error: DatabaseError): Effect.Effect<never, WebError> =>
  isUniqueConstraintViolation(error)
    ? Effect.fail(
        new WebError({ reason: 'conflict', message: 'A user with this email already exists.' }),
      )
    : Effect.die(error);

/**
 * Builds the failure for a user, identity or token that cannot be found.
 */
export const userNotFound = (message: string) => new WebError({ reason: 'not_found', message });

/**
 * Field label used in validation messages for a user's display name.
 */
const DISPLAY_NAME_FIELD = 'Display name';

/**
 * Text field that is blank when empty: trimmed, longer than `maxLength` is rejected with the
 * field's message, and an empty value becomes null.
 */
const optionalText = (maxLength: number, label: string) =>
  Schema.Trim.check(maxLengthCheck(label, maxLength)).pipe(
    Schema.decodeTo(Schema.NullOr(Schema.String), {
      decode: SchemaGetter.transform((value: string) => (value.length === 0 ? null : value)),
      encode: SchemaGetter.transform((value: string | null) => value ?? ''),
    }),
  );

/**
 * Shared user id validator for user-management mutations.
 */
const UserIdSchema = Schema.Trim.check(Schema.isMinLength(1));

/**
 * The address pattern zod's `.email()` check used, kept so the same addresses are accepted.
 */
const EMAIL_PATTERN =
  /^(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;

/**
 * Shared email validator for dashboard allowlist users.
 */
const EmailSchema = Schema.Trim.check(
  Schema.isPattern(EMAIL_PATTERN, { message: 'Invalid email address' }),
  Schema.isMaxLength(320),
);

/**
 * Request schema for creating users.
 */
export const CreateUserSchema = Schema.Struct({
  /**
   * Email address identifying the user.
   */
  email: EmailSchema,

  /**
   * Optional human-readable display name.
   */
  displayName: optionalText(INPUT_LIMITS.displayName, DISPLAY_NAME_FIELD),

  /**
   * Initial dashboard role.
   */
  role: Schema.Literals(userRoles).pipe(
    Schema.withDecodingDefaultType(Effect.succeed('member' as const)),
  ),
});

/**
 * Request schema for changing a user's dashboard role.
 */
export const UpdateUserRoleSchema = Schema.Struct({
  /**
   * Target user id.
   */
  userId: UserIdSchema,

  /**
   * New dashboard role.
   */
  role: Schema.Literals(userRoles),
});

/**
 * Request schema for updating user profiles.
 */
export const UpdateUserProfileSchema = Schema.Struct({
  /**
   * Target user id.
   */
  userId: UserIdSchema,

  /**
   * Updated email address.
   */
  email: EmailSchema,

  /**
   * Updated display name, or blank to clear.
   */
  displayName: optionalText(INPUT_LIMITS.displayName, DISPLAY_NAME_FIELD),
});

/**
 * Request schema for deleting users.
 */
export const DeleteUserSchema = Schema.Struct({
  /**
   * Target user id.
   */
  userId: UserIdSchema,
});

/**
 * Request schema for session revocation operations.
 */
export const RevokeSessionSchema = Schema.Struct({
  /**
   * Session identifier to revoke.
   */
  sessionId: Schema.Trim.check(Schema.isMinLength(1)),
});

/**
 * Request schema for unlinking a sign-in identity.
 */
export const UnlinkUserIdentitySchema = Schema.Struct({
  /**
   * Provider identity identifier to remove.
   */
  identityId: Schema.Trim.check(Schema.isMinLength(1)),
});

/**
 * Request schema for user-owned token revocation operations.
 */
export const RevokeUserTokenSchema = Schema.Struct({
  /**
   * Token owner user id.
   */
  userId: UserIdSchema,

  /**
   * Token identifier to revoke.
   */
  tokenId: Schema.Trim.check(Schema.isMinLength(1)),
});

/**
 * Longest lifetime, in days, that a user-context registry token can be given.
 */
const MAX_USER_TOKEN_EXPIRY_DAYS = 365;

/**
 * Request schema for generating a registry token in user context.
 */
export const CreateUserTokenSchema = Schema.Struct({
  /**
   * Retry key supplied by a dashboard form.
   */
  issuanceId: IssuanceId,

  /**
   * Owner user id.
   */
  userId: UserIdSchema,

  /**
   * Token display name.
   */
  name: Schema.Trim.check(Schema.isMinLength(1), maxLengthCheck('Name', INPUT_LIMITS.name)),

  /**
   * Optional token description.
   */
  description: optionalText(INPUT_LIMITS.tokenDescription, 'Description'),

  /**
   * Whether the token is limited to read-only operations.
   */
  readonly: Schema.Boolean.pipe(Schema.withDecodingDefaultType(Effect.succeed(true))),

  /**
   * Optional npm package restricting token access.
   */
  packageTarget: optionalText(INPUT_LIMITS.target, 'Package target').check(
    Schema.makeFilter(
      (value: string | null) =>
        value === null || PACKAGE_NAME_PATTERN.test(value) || 'Enter a valid package name.',
    ),
  ),

  /**
   * Optional expiration window in days, or null for no expiration.
   */
  expiresInDays: Schema.NullOr(
    Schema.Number.check(
      Schema.isInt(),
      Schema.isBetween({ minimum: 1, maximum: MAX_USER_TOKEN_EXPIRY_DAYS }),
    ),
  ).pipe(Schema.withDecodingDefaultType(Effect.succeed(null))),
});

/**
 * SQL condition that keeps a write from removing the last administrator.
 *
 * It holds when the target is not an administrator or another administrator exists. It is evaluated
 * inside the same statement as the write, so concurrent demotions cannot both succeed.
 */
export function keepsAnotherAdmin(userId: string) {
  return Sql.or(
    sql`"users"."role" <> ${'admin'}`,
    sql`exists (select 1 from "users" as other_admins where other_admins.role = 'admin' and other_admins.id <> ${userId})`,
  );
}

/**
 * Counts administrators other than the given user.
 */
export const countOtherAdmins = Effect.fnUntraced(function* (userId: string) {
  const row = yield* db('users.countOtherAdmins', (client) =>
    Sql.first(
      { total: Schema.Number },
      client`SELECT count(*) AS "total"
FROM "users"
WHERE (("users"."role" = ${'admin'}) AND ("users"."id" <> ${userId}))`,
    ),
  );
  return row?.total ?? 0;
});

/**
 * Returns whether a stored dashboard session is still usable.
 */
export function isSessionActive(
  session: { idleExpiresAt: number; absoluteExpiresAt: number },
  now: number,
): boolean {
  return session.idleExpiresAt > now && session.absoluteExpiresAt > now;
}

/**
 * Computes the latest session use timestamp for a user.
 */
export function latestSessionSeenAt(sessions: Array<UserSession>): number | null {
  if (sessions.length === 0) {
    return null;
  }

  return sessions.reduce((latest, session) => Math.max(latest, session.lastSeenAt), 0);
}

/**
 * Canonicalizes user email input.
 */
export function canonicalEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Normalizes optional profile and token text fields.
 */
export function optionalUserText(value: string | null): string | null {
  const text = value?.trim() ?? '';
  return text.length === 0 ? null : text;
}

/**
 * Validates that a user exists before mutating dependent resources.
 */
export const assertUserExists = Effect.fnUntraced(function* (userId: string) {
  const row = yield* db('users.exists', (client) =>
    Sql.first(
      { id: users.fields.id },
      client`SELECT "users"."id"
FROM "users"
WHERE "users"."id" = ${userId}`,
    ),
  );
  if (row === undefined) {
    return yield* userNotFound(USER_NOT_FOUND_MESSAGE);
  }

  return undefined;
});

/**
 * Loads safe user fields for audit payloads.
 */
export const loadUserForAudit = Effect.fnUntraced(function* (userId: string) {
  return yield* db('users.findForAudit', (client) =>
    Sql.first(
      { email: users.fields.email, displayName: users.fields.displayName },
      client`SELECT "users"."email", "users"."display_name" AS "displayName"
FROM "users"
WHERE "users"."id" = ${userId}`,
    ),
  );
});

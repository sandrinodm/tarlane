import type { UserRole } from '@tarlane/db';

import { Effect } from 'effect';

import { WebError } from '../runtime/errors.server.ts';

/**
 * Message shown when a member attempts an administrator-only action.
 */
const ADMIN_REQUIRED_MESSAGE =
  'This action requires an administrator. Ask an admin to change your role.';

/**
 * Fails with the admin-required `WebError` unless the user is an administrator.
 */
export const requireAdminRole = (user: {
  readonly role?: UserRole | undefined;
}): Effect.Effect<void, WebError> =>
  user.role === 'admin'
    ? Effect.void
    : Effect.fail(new WebError({ reason: 'admin_required', message: ADMIN_REQUIRED_MESSAGE }));

/**
 * Fails unless the user is an administrator or acts on their own record.
 */
export const requireAdminOrSelf = (
  user: { readonly id: string; readonly role?: UserRole | undefined },
  userId: string,
): Effect.Effect<void, WebError> => (user.id === userId ? Effect.void : requireAdminRole(user));

import { WebConfig } from '@/server/runtime/config.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { Effect, Option } from 'effect';

import type { AuthProviderConfig } from './model.ts';

/**
 * Returns the sign-in providers with complete credentials configured.
 */
export const getAuthProviderConfigHandler = Effect.fn('auth.getAuthProviderConfigHandler')(
  function* () {
    const config = yield* WebConfig;
    return {
      google: Option.isSome(config.google),
      github: Option.isSome(config.github),
      okta: Option.isSome(config.okta),
      auth0: Option.isSome(config.auth0),
    } satisfies AuthProviderConfig;
  },
);

/**
 * Returns the current user for the request session, if one is active.
 */
export const getCurrentUserHandler = Effect.fn('auth.getCurrentUserHandler')(function* () {
  return yield* (yield* CurrentUser).option;
});

/**
 * Returns the current user or redirects anonymous requests to login.
 */
export const requireUserHandler = Effect.fn('auth.requireUserHandler')(function* () {
  return yield* (yield* CurrentUser).required;
});

/**
 * Returns the current user when they are an administrator. Anonymous requests redirect to login;
 * members get an error naming the missing role.
 */
export const requireAdminHandler = Effect.fn('auth.requireAdminHandler')(function* () {
  return yield* (yield* CurrentUser).admin;
});

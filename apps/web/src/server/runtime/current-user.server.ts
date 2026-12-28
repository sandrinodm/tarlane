import type { UserRole } from '@tarlane/db';

import { Context, Effect, Layer } from 'effect';

import type { WebError } from './errors.server.ts';

import { requireAdminRole } from '../auth/roles.server.ts';
import { Session } from '../auth/session.server.ts';
import { Sessions } from '../services/sessions.service.ts';
import { nowSeconds } from '../utils.server.ts';
import { WebConfig } from './config.server.ts';
import { Redirect } from './errors.server.ts';

/**
 * Authenticated dashboard user used by the page context.
 */
export type AuthenticatedUser = {
  /**
   * Stable user identifier.
   */
  id: string;

  /**
   * User email address.
   */
  email: string;

  /**
   * Optional dashboard display name.
   */
  displayName: string | null;

  /**
   * Dashboard role: administrators manage users and registry settings.
   */
  role: UserRole;
};

/**
 * The user behind the current request.
 */
export class CurrentUser extends Context.Service<
  CurrentUser,
  {
    /**
     * The signed-in user, or null for anonymous requests. Touches the session row: an expired
     * session is deleted and an active one has its idle expiry extended. Call it once per request.
     */
    readonly option: Effect.Effect<AuthenticatedUser | null>;

    /**
     * The signed-in user; anonymous requests fail with `Redirect({ to: '/login' })`.
     */
    readonly required: Effect.Effect<AuthenticatedUser, Redirect>;

    /**
     * The signed-in administrator; anonymous requests fail with a login redirect and members with
     * the admin-required `WebError`.
     */
    readonly admin: Effect.Effect<AuthenticatedUser, Redirect | WebError>;
  }
>()('@tarlane/web/CurrentUser') {
  /**
   * Resolves the user from the signed session cookie and the session row.
   */
  static readonly layer: Layer.Layer<CurrentUser, never, Session | Sessions | WebConfig> =
    Layer.effect(
      CurrentUser,
      Effect.gen(function* () {
        const session = yield* Session;
        const sessions = yield* Sessions;
        const config = yield* WebConfig;

        const option = Effect.gen(function* () {
          const sessionId = (yield* session.data).sessionId;
          if (sessionId === undefined) {
            return null;
          }

          const now = yield* nowSeconds;
          const user = yield* sessions.loadUser(sessionId, now, config.session.idleLifetimeSeconds);
          if (user === null) {
            return null;
          }

          return {
            id: user.userId,
            email: user.email,
            displayName: user.displayName,
            role: user.role,
          };
        });
        return fromOption(option);
      }),
    );

  /**
   * The user a request already resolved, so the handlers of that request do not read and touch the
   * session again.
   */
  static resolved(user: AuthenticatedUser | null): CurrentUser['Service'] {
    return fromOption(Effect.succeed(user));
  }

  /**
   * Fixed user, or null for an anonymous request, for specs.
   */
  static layerTest(user: AuthenticatedUser | null): Layer.Layer<CurrentUser> {
    return Layer.succeed(CurrentUser, CurrentUser.resolved(user));
  }
}

/**
 * Derives `required` and `admin` from an effect that reads the user.
 */
function fromOption(option: Effect.Effect<AuthenticatedUser | null>): CurrentUser['Service'] {
  const required = Effect.filterOrFail(
    option,
    (user): user is AuthenticatedUser => user !== null,
    () => new Redirect({ to: '/login' }),
  );
  return CurrentUser.of({
    option,
    required,
    admin: Effect.tap(required, requireAdminRole),
  });
}

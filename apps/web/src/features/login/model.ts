import type { AuthenticatedUser } from '@/server/runtime/current-user.server.ts';

/**
 * Authenticated user returned to route loaders.
 */
export type CurrentUser = AuthenticatedUser;

/**
 * Authentication providers available to the public login route.
 */
export type AuthProviderConfig = {
  /**
   * Whether Google OAuth credentials are completely configured.
   */
  google: boolean;

  /**
   * Whether GitHub OAuth credentials are completely configured.
   */
  github: boolean;

  /**
   * Whether Okta OIDC settings are completely configured.
   */
  okta: boolean;

  /**
   * Whether Auth0 OIDC settings are completely configured.
   */
  auth0: boolean;
};

import { routeHandler } from '@/server/runtime/bridge.server.ts';

import {
  handleAuth0BackchannelLogout,
  handleOktaGlobalTokenRevocation,
} from './idp-logout.server.ts';
import { logout } from './logout.server.ts';
import { handleOidcCallback, startOidcLogin } from './oidc-login.server.ts';
import {
  handleGitHubCallback,
  handleGoogleCallback,
  startGitHubLogin,
  startGoogleLogin,
} from './provider-login.server.ts';

/**
 * Auth0 OpenID Connect Back-Channel Logout API route.
 */
const auth0BackchannelLogout = (request: Request) =>
  routeHandler(request, handleAuth0BackchannelLogout());

/**
 * Auth0 OIDC callback API route.
 */
export const auth0Callback = (request: Request) =>
  routeHandler(request, handleOidcCallback('auth0'));

/**
 * Auth0 OIDC start API route.
 */
export const auth0Start = (request: Request) => routeHandler(request, startOidcLogin('auth0'));

/**
 * GitHub OAuth callback API route.
 */
export const githubCallback = (request: Request) => routeHandler(request, handleGitHubCallback());

/**
 * GitHub OAuth start API route.
 */
export const githubStart = (request: Request) => routeHandler(request, startGitHubLogin());

/**
 * Google OAuth callback API route.
 */
export const googleCallback = (request: Request) => routeHandler(request, handleGoogleCallback());

/**
 * Google OAuth start API route.
 */
export const googleStart = (request: Request) => routeHandler(request, startGoogleLogin());

/**
 * Dashboard logout API route.
 */
const authLogout = (request: Request) => routeHandler(request, logout());

/**
 * Okta OIDC callback API route.
 */
export const oktaCallback = (request: Request) => routeHandler(request, handleOidcCallback('okta'));

/**
 * Okta Universal Logout (Global Token Revocation) API route.
 */
const oktaGlobalTokenRevocation = (request: Request) =>
  routeHandler(request, handleOktaGlobalTokenRevocation());

/**
 * Okta OIDC start API route.
 */
export const oktaStart = (request: Request) => routeHandler(request, startOidcLogin('okta'));

/**
 * Explicit paths keep OAuth callbacks and signed logout routes separate from dashboard actions.
 */
export const providers: ReadonlyMap<
  string,
  { method: string; handle: (request: Request) => Promise<Response> }
> = new Map([
  ['/api/auth/auth0/backchannel-logout', { method: 'ANY', handle: auth0BackchannelLogout }],
  ['/api/auth/auth0/callback', { method: 'GET', handle: auth0Callback }],
  ['/api/auth/auth0/start', { method: 'GET', handle: auth0Start }],
  ['/api/auth/github/callback', { method: 'GET', handle: githubCallback }],
  ['/api/auth/github/start', { method: 'GET', handle: githubStart }],
  ['/api/auth/google/callback', { method: 'GET', handle: googleCallback }],
  ['/api/auth/google/start', { method: 'GET', handle: googleStart }],
  ['/api/auth/logout', { method: 'POST', handle: authLogout }],
  ['/api/auth/okta/callback', { method: 'GET', handle: oktaCallback }],
  ['/api/auth/okta/global-token-revocation', { method: 'ANY', handle: oktaGlobalTokenRevocation }],
  ['/api/auth/okta/start', { method: 'GET', handle: oktaStart }],
]);

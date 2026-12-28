import { Effect, Option } from 'effect';

import { WebConfig } from '../runtime/config.server.ts';
import { CurrentRequest } from '../runtime/request.server.ts';
import { createGitHubAuthorization, verifyGitHubCallback } from './github.server.ts';
import { createGoogleAuthorization, verifyGoogleCallback } from './google.server.ts';
import { completeOAuthCallback } from './oauth-callback.server.ts';
import { setOAuthStateCookie } from './oauth-state.server.ts';

/**
 * Starts Google OIDC login and stores short-lived callback state, then redirects the browser to
 * Google. Unconfigured providers answer 404. A failure is a defect: the route answers 500.
 */
export const startGoogleLogin = Effect.fn('auth.startGoogleLogin')(function* () {
  const settings = yield* WebConfig;
  if (Option.isNone(settings.google)) {
    return notFound();
  }

  const authorization = yield* createGoogleAuthorization().pipe(Effect.orDie);
  yield* setOAuthStateCookie({
    provider: 'google',
    state: authorization.state,
    codeVerifier: authorization.codeVerifier,
    nonce: authorization.nonce,
  });

  return new Response(null, { status: 302, headers: { Location: authorization.url.toString() } });
});

/**
 * Completes Google OIDC login, creates a dashboard session, and redirects. Unconfigured providers
 * answer 404.
 */
export const handleGoogleCallback = Effect.fn('auth.handleGoogleCallback')(function* () {
  const settings = yield* WebConfig;
  if (Option.isNone(settings.google)) {
    return notFound();
  }

  const request = yield* (yield* CurrentRequest).request;

  return yield* completeOAuthCallback({
    provider: 'google',
    requireNonce: true,
    verify: ({ codeVerifier, state, nonce }) =>
      verifyGoogleCallback(request, codeVerifier, state, nonce ?? '').pipe(
        Effect.map((identity) => ({
          subject: identity.subject,
          email: identity.email,
          sessionId: null,
          authTime: null,
          providerClaims: {
            sub: identity.subject,
            email: identity.email,
            email_verified: true,
            hd: identity.hostedDomain,
            name: identity.name,
          },
        })),
      ),
  });
});

/**
 * Starts GitHub OAuth login and stores short-lived callback state, then redirects the browser to
 * GitHub. Unconfigured providers answer 404. A failure is a defect: the route answers 500.
 */
export const startGitHubLogin = Effect.fn('auth.startGitHubLogin')(function* () {
  const settings = yield* WebConfig;
  if (Option.isNone(settings.github)) {
    return notFound();
  }

  const authorization = yield* createGitHubAuthorization();
  yield* setOAuthStateCookie({
    provider: 'github',
    state: authorization.state,
    codeVerifier: authorization.codeVerifier,
    nonce: authorization.nonce,
  });

  return new Response(null, { status: 302, headers: { Location: authorization.url.toString() } });
});

/**
 * Completes GitHub OAuth login, creates a dashboard session, and redirects. Unconfigured providers
 * answer 404.
 */
export const handleGitHubCallback = Effect.fn('auth.handleGitHubCallback')(function* () {
  const settings = yield* WebConfig;
  if (Option.isNone(settings.github)) {
    return notFound();
  }

  const request = yield* (yield* CurrentRequest).request;

  return yield* completeOAuthCallback({
    provider: 'github',
    requireNonce: false,
    verify: ({ codeVerifier, state }) =>
      verifyGitHubCallback(request, codeVerifier, state).pipe(
        Effect.map((identity) => ({
          subject: identity.subject,
          email: identity.email,
          sessionId: null,
          authTime: null,
          providerClaims: {
            id: identity.subject,
            email: identity.email,
            email_verified: true,
            name: identity.name,
          },
        })),
      ),
  });
});

/**
 * Builds the response for a disabled provider.
 */
function notFound(): Response {
  return new Response('Not found', { status: 404 });
}

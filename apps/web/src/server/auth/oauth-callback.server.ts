import type { Schema } from 'effect';

import { requestPath } from '@tarlane/workers';
import { Effect, Result } from 'effect';

import type { CreateSessionInput } from '../services/sessions.service.ts';
import type { LoginError } from './login-error.server.ts';
import type { LoginRejected } from './login-rejection.server.ts';
import type { OAuthProvider } from './oauth-state.server.ts';

import { WebConfig } from '../runtime/config.server.ts';
import { CurrentRequest } from '../runtime/request.server.ts';
import { Sessions } from '../services/sessions.service.ts';
import { Users, resolveLoginUser } from '../services/users.service.ts';
import { nowSeconds } from '../utils.server.ts';
import {
  logLoginFailure,
  safeAuditLoginFailure,
  safeAuditLoginSuccess,
} from './login-audit.server.ts';
import { explainSessionRejection } from './login-rejection.server.ts';
import {
  clearOAuthStateCookie,
  OAUTH_STATE_COOKIE_MAX_AGE_SECONDS,
  readOAuthStateCookie,
} from './oauth-state.server.ts';
import { Session } from './session.server.ts';

/**
 * Shortest remaining session lifetime in seconds worth creating. An OIDC login with less left
 * restarts once with `prompt=login`; the second attempt is accepted as is, so a lifetime configured
 * below this value cannot loop.
 */
const MINIMUM_SESSION_REMAINING_SECONDS = 60;

/**
 * Provider identity that a verified OAuth callback hands to the shared login completion.
 */
type VerifiedProviderIdentity = {
  /**
   * Stable provider subject identifier.
   */
  subject: string;

  /**
   * Verified lowercase email address.
   */
  email: string;

  /**
   * Identity provider session identifier (`sid`), or null when the provider does not issue one.
   */
  sessionId: string | null;

  /**
   * Unix timestamp of the user's authentication at the provider (`auth_time`), or null when the
   * provider does not report it.
   */
  authTime: number | null;

  /**
   * Sanitized provider claims retained on the linked identity.
   */
  providerClaims: Schema.JsonObject;
};

/**
 * Per-provider inputs for completing an OAuth callback.
 */
export type OAuthCallbackInput<R> = {
  /**
   * Provider whose callback is being completed.
   */
  provider: OAuthProvider;

  /**
   * Whether the stored state must carry an OIDC nonce.
   */
  requireNonce: boolean;

  /**
   * Verifies the provider callback and returns the verified identity. A `LoginRejected` failure
   * ends the login with its own reason; every other failure, expected or not, ends it with
   * `callback_failed`.
   */
  verify: (state: {
    /**
     * PKCE code verifier stored at login start.
     */
    codeVerifier: string;

    /**
     * CSRF state stored at login start.
     */
    state: string;

    /**
     * OIDC nonce stored at login start, when one was issued.
     */
    nonce: string | null;
  }) => Effect.Effect<VerifiedProviderIdentity, LoginError | LoginRejected, R>;
};

/**
 * Completes an OAuth callback: checks the sealed state, verifies the provider response, signs in an
 * existing user matched by verified email, pins the provider identity, creates a session, and
 * redirects.
 *
 * Every failure ends in a redirect to `/login?error=<reason>`, or once to a forced provider login
 * when the provider session is too old or was logged out: nothing in this effect fails, and a
 * session row is created only after the identity is verified, matched and linked. Audit writes are
 * best effort and never fail a login. The request is the one `CurrentRequest` serves.
 */
export const completeOAuthCallback = Effect.fn('auth.completeOAuthCallback')(function* <R>(
  input: OAuthCallbackInput<R>,
) {
  const { provider } = input;
  const request = yield* (yield* CurrentRequest).request;
  const headers = new Headers();
  const oauthState = yield* readOAuthStateCookie(provider);

  yield* clearOAuthStateCookie(provider);
  // Missing or tampered OAuth state is log-only; unauthenticated invalid-state requests can be
  // abused for audit spam.
  if (oauthState === null || (input.requireNonce && oauthState.nonce === null)) {
    yield* logLoginFailure(provider, 'missing_oauth_state', null, null);

    return redirectToLogin(headers, 'missing_oauth_state');
  }

  if (callbackState(request) !== oauthState.state) {
    yield* logLoginFailure(provider, 'invalid_oauth_state', null, null);

    return redirectToLogin(headers, 'invalid_oauth_state');
  }

  return yield* finishVerifiedCallback({
    input,
    oauthState,
    request,
    headers,
  }).pipe(
    Effect.catchTag('LoginRejected', (rejected) =>
      Effect.gen(function* () {
        yield* logLoginFailure(provider, rejected.reason, null, null);
        yield* safeAuditLoginFailure(provider, rejected.reason);

        return redirectToLogin(headers, rejected.reason);
      }),
    ),
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        yield* Effect.logError('auth callback failed', cause).pipe(
          Effect.annotateLogs({
            event: 'auth.callback.failed',
            path: requestPath(request),
            provider,
          }),
        );

        // Pre-identity callback failures are structured-log-only, matching missing/invalid state,
        // so replayed state cookies cannot flood audit_logs.
        return redirectToLogin(headers, 'callback_failed');
      }),
    ),
  );
});

/**
 * Completes login after callback state has been checked: verifies the provider response, resolves
 * and links the user, creates the session, and writes the success response.
 */
const finishVerifiedCallback = Effect.fnUntraced(function* <R>(params: {
  input: OAuthCallbackInput<R>;
  oauthState: {
    codeVerifier: string;
    state: string;
    nonce: string | null;
    forcedLogin?: boolean | undefined;
    expiresAt?: number | undefined;
  };
  request: Request;
  headers: Headers;
}) {
  const { input, oauthState, request, headers } = params;
  const { provider } = input;
  const users = yield* Users;

  const providerIdentity = yield* input.verify({
    codeVerifier: oauthState.codeVerifier,
    state: oauthState.state,
    nonce: oauthState.nonce,
  });
  const now = yield* nowSeconds;
  const user = yield* users.findByEmail(providerIdentity.email);
  const loginResolution = resolveLoginUser({
    user,
    email: providerIdentity.email,
  });
  if (!loginResolution.ok) {
    yield* logLoginFailure(
      provider,
      loginResolution.reason,
      providerIdentity.email,
      user?.id ?? null,
    );
    yield* safeAuditLoginFailure(
      provider,
      loginResolution.reason,
      providerIdentity.email,
      user?.id ?? null,
    );

    return redirectToLogin(headers, loginResolution.reason);
  }

  const linked = yield* Effect.result(
    users.linkIdentity({
      userId: loginResolution.userId,
      provider,
      providerSubject: providerIdentity.subject,
      email: providerIdentity.email,
      emailVerified: true,
      providerClaims: providerIdentity.providerClaims,
      now,
    }),
  );
  if (Result.isFailure(linked)) {
    const reason =
      linked.failure.reason === 'email_mismatch' ? 'email_mismatch' : 'identity_conflict';
    yield* logLoginFailure(provider, reason, providerIdentity.email, loginResolution.userId);
    yield* safeAuditLoginFailure(provider, reason, providerIdentity.email, loginResolution.userId);

    return redirectToLogin(headers, reason);
  }

  const loginStartedAt =
    oauthState.expiresAt === undefined
      ? now
      : Math.min(now, oauthState.expiresAt - OAUTH_STATE_COOKIE_MAX_AGE_SECONDS);
  return yield* issueLoginSession({
    provider,
    userId: loginResolution.userId,
    identityId: linked.success,
    providerIdentity,
    forcedLogin: oauthState.forcedLogin === true,
    loginStartedAt,
    now,
    request,
    headers,
  });
});

/**
 * Issues a dashboard session for a verified, linked login or requests fresh authentication when the
 * provider authentication is too close to expiring.
 */
const issueLoginSession = Effect.fnUntraced(function* (params: {
  provider: OAuthProvider;
  userId: string;
  identityId: string;
  providerIdentity: VerifiedProviderIdentity;
  forcedLogin: boolean;
  loginStartedAt: number;
  now: number;
  request: Request;
  headers: Headers;
}) {
  const {
    provider,
    userId,
    identityId,
    providerIdentity,
    forcedLogin,
    loginStartedAt,
    now,
    request,
    headers,
  } = params;
  const config = yield* WebConfig;
  const sessions = yield* Sessions;
  const session = yield* Session;
  const sessionToken = yield* sessions.newToken;
  const absoluteLifetimeSeconds = config.session.absoluteLifetimeSeconds;
  // The session never outlives the user's real authentication age at the provider.
  const absoluteExpiresAt =
    providerIdentity.authTime === null
      ? now + absoluteLifetimeSeconds
      : Math.min(now, providerIdentity.authTime) + absoluteLifetimeSeconds;
  // The provider can authenticate up to its clock tolerance past max_age, which leaves a
  // session that expires almost at once.
  if (
    providerIdentity.authTime !== null &&
    absoluteExpiresAt - now < MINIMUM_SESSION_REMAINING_SECONDS &&
    !forcedLogin
  ) {
    yield* Effect.logWarning(
      'provider authentication too old, asking for fresh authentication',
    ).pipe(
      Effect.annotateLogs({
        event: 'auth.login.reauthentication_required',
        path: requestPath(request),
        provider,
      }),
    );
    return redirectToForcedLogin(headers, provider);
  }

  // A forced login is not repeated. Its authentication can still be past the session lifetime, by
  // the same clock tolerance, and would only create a session that has already expired.
  if (absoluteExpiresAt <= now) {
    yield* logLoginFailure(provider, 'authentication_too_old', providerIdentity.email, userId);
    yield* safeAuditLoginFailure(
      provider,
      'authentication_too_old',
      providerIdentity.email,
      userId,
    );
    return redirectToLogin(headers, 'callback_failed');
  }

  const sessionInput: CreateSessionInput = {
    userId,
    token: sessionToken,
    lastIp: yield* (yield* CurrentRequest).ipAddress,
    now,
    idleExpiresAt: Math.min(now + config.session.idleLifetimeSeconds, absoluteExpiresAt),
    absoluteExpiresAt,
    loginProvider: provider,
    providerSubject: providerIdentity.subject,
    providerSessionId: providerIdentity.sessionId,
    authTime: providerIdentity.authTime,
    expectedEmail: providerIdentity.email,
    loginStartedAt,
  };
  const createdSessionId = yield* sessions.create(sessionInput);
  if (createdSessionId === null) {
    const reason = yield* explainSessionRejection(sessionInput);
    yield* logLoginFailure(provider, reason, providerIdentity.email, userId);
    yield* safeAuditLoginFailure(provider, reason, providerIdentity.email, userId);
    // Signing in again reuses a provider session that predates the logout, so only fresh
    // authentication can succeed. It is asked for once: a rejected forced login ends below. Only
    // the OIDC providers, which report an authentication time, support it. `logout_during_login`
    // needs none of this: starting again from the login page is enough.
    if (reason === 'provider_logout' && providerIdentity.authTime !== null && !forcedLogin) {
      return redirectToForcedLogin(headers, provider);
    }

    return redirectToLogin(
      headers,
      reason === 'email_mismatch' || reason === 'unknown_user' ? reason : 'callback_failed',
    );
  }

  yield* safeAuditLoginSuccess({
    provider,
    userId,
    actorLabel: providerIdentity.email,
    identityId,
    now,
  });

  // The new cookie replaces the one this browser had, so end the session behind it.
  const previousToken = (yield* session.data).sessionId;
  if (previousToken !== undefined) {
    yield* sessions.revoke(previousToken);
  }

  yield* session.update({ sessionId: sessionToken });
  headers.set('Location', '/');

  return new Response(null, { status: 302, headers });
});

/**
 * Creates a redirect that restarts the login and makes the provider ask for credentials again.
 */
function redirectToForcedLogin(headers: Headers, provider: OAuthProvider): Response {
  headers.set('Location', `/api/auth/${provider}/start?prompt=login`);

  return new Response(null, { status: 302, headers });
}

/**
 * Creates a login failure redirect response.
 */
function redirectToLogin(headers: Headers, reason: string): Response {
  headers.set('Location', `/login?error=${encodeURIComponent(reason)}`);

  return new Response(null, { status: 302, headers });
}

/**
 * Reads the callback state query parameter before provider verification.
 */
function callbackState(request: Request): string | null {
  return new URL(request.url).searchParams.get('state');
}

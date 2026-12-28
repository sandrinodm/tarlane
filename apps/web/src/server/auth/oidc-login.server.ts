import { Effect, Option } from 'effect';

import type { OidcProviderId } from './oidc-providers.server.ts';

import { WebConfig } from '../runtime/config.server.ts';
import { CurrentRequest } from '../runtime/request.server.ts';
import { completeOAuthCallback } from './oauth-callback.server.ts';
import { setOAuthStateCookie } from './oauth-state.server.ts';
import { createOidcAuthorization, verifyOidcCallback } from './oidc.server.ts';

/**
 * Starts OIDC login for a provider: stores sealed callback state and redirects to the identity
 * provider. Unconfigured providers answer 404. A request with `?prompt=login` (the only accepted
 * value) forces the provider to ask for credentials again; the stored state remembers it so the
 * callback cannot loop.
 *
 * Any failure, expected or not, is logged and answered with a redirect to
 * `/login?error=callback_failed`.
 */
export const startOidcLogin = Effect.fn('auth.startOidcLogin')(function* (id: OidcProviderId) {
  const settings = yield* WebConfig;
  const config = Option.getOrNull(settings[id]);
  if (config === null) {
    return notFound();
  }

  const request = yield* (yield* CurrentRequest).request;
  const forceLogin = new URL(request.url).searchParams.get('prompt') === 'login';

  return yield* Effect.gen(function* () {
    const authorization = yield* createOidcAuthorization(config, settings.appPublicUrl, {
      forceLogin,
    });
    const oauthState = {
      provider: id,
      state: authorization.state,
      codeVerifier: authorization.codeVerifier,
      nonce: authorization.nonce,
    };
    yield* setOAuthStateCookie(forceLogin ? { ...oauthState, forcedLogin: true } : oauthState);

    return new Response(null, { status: 302, headers: { Location: authorization.url.toString() } });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logError('auth start failed', cause).pipe(
        Effect.annotateLogs({ event: 'auth.start.failed', provider: id }),
        Effect.as(
          new Response(null, {
            status: 302,
            headers: { Location: '/login?error=callback_failed' },
          }),
        ),
      ),
    ),
  );
});

/**
 * Completes OIDC login for a provider. Unconfigured providers answer 404.
 */
export const handleOidcCallback = Effect.fn('auth.handleOidcCallback')(function* (
  id: OidcProviderId,
) {
  const settings = yield* WebConfig;
  const config = Option.getOrNull(settings[id]);
  if (config === null) {
    return notFound();
  }

  const request = yield* (yield* CurrentRequest).request;

  return yield* completeOAuthCallback({
    provider: id,
    requireNonce: true,
    verify: ({ codeVerifier, state, nonce }) =>
      verifyOidcCallback(
        config,
        settings.appPublicUrl,
        request,
        codeVerifier,
        state,
        nonce ?? '',
      ).pipe(
        Effect.map((identity) => ({
          subject: identity.subject,
          email: identity.email,
          sessionId: identity.sessionId,
          authTime: identity.authTime,
          providerClaims: {
            sub: identity.subject,
            iss: config.issuer,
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

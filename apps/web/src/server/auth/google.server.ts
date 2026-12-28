import { Effect, Option, Redacted } from 'effect';
import * as oauth from 'oauth4webapi';

import type { WebSettings } from '../runtime/config.server.ts';

import { WebConfig } from '../runtime/config.server.ts';
import { sanitizeErrorCause } from './error-cause.server.ts';
import { LoginError } from './login-error.server.ts';
import { OidcDiscovery } from './oidc-discovery.server.ts';

/**
 * Upper bound for every outbound request to Google.
 */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Verified identity returned by Google's OIDC callback.
 */
export type GoogleOAuthIdentity = {
  /**
   * Dashboard login provider.
   */
  provider: 'google';

  /**
   * Stable Google subject claim.
   */
  subject: string;

  /**
   * Verified lowercase email address.
   */
  email: string;

  /**
   * Optional display name claim.
   */
  name: string | null;

  /**
   * Google Workspace hosted domain claim, when present.
   */
  hostedDomain: string | null;
};

/**
 * Creates a Google OIDC authorization URL and matching PKCE callback state.
 *
 * Google is a fixed host, so `oauth4webapi` makes its discovery request with its default `fetch`;
 * nothing in the request depends on user input.
 */
export const createGoogleAuthorization = Effect.fn('Google.createGoogleAuthorization')(
  function* () {
    const settings = yield* WebConfig;
    const as = yield* (yield* OidcDiscovery).discoverGoogle;
    const authorizationEndpoint = yield* requireEndpoint(
      as.authorization_endpoint,
      'google_authorization_failed',
    );
    const state = oauth.generateRandomState();
    const codeVerifier = oauth.generateRandomCodeVerifier();
    const nonce = oauth.generateRandomNonce();
    const codeChallenge = yield* Effect.promise(() =>
      oauth.calculatePKCECodeChallenge(codeVerifier),
    );

    const url = new URL(authorizationEndpoint);
    url.searchParams.set('client_id', googleCredentials(settings).clientId);
    url.searchParams.set('redirect_uri', googleRedirectUri(settings));
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid email profile');
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');

    return { url, state, codeVerifier, nonce };
  },
);

/**
 * Validates a Google OIDC callback and returns the verified provider identity.
 */
export const verifyGoogleCallback = Effect.fn('Google.verifyGoogleCallback')(function* (
  request: Request,
  codeVerifier: string,
  expectedState: string,
  expectedNonce: string,
) {
  const settings = yield* WebConfig;
  const credentials = googleCredentials(settings);
  const as = yield* (yield* OidcDiscovery).discoverGoogle;
  const client: oauth.Client = { client_id: credentials.clientId };

  const tokenResponse = yield* Effect.tryPromise({
    try: async () => {
      const callbackParameters = oauth.validateAuthResponse(
        as,
        client,
        new URL(request.url),
        expectedState,
      );
      const response = await oauth.authorizationCodeGrantRequest(
        as,
        client,
        oauth.ClientSecretPost(Redacted.value(credentials.clientSecret)),
        callbackParameters,
        googleRedirectUri(settings),
        codeVerifier,
        { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
      );
      const tokens = await oauth.processAuthorizationCodeResponse(as, client, response, {
        expectedNonce,
        requireIdToken: true,
      });
      await oauth.validateApplicationLevelSignature(as, response, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      return tokens;
    },
    catch: (error) => callbackFailed(error),
  });
  const claims = oauth.getValidatedIdTokenClaims(tokenResponse);
  if (
    claims === undefined ||
    typeof claims.sub !== 'string' ||
    typeof claims.email !== 'string' ||
    claims.email_verified !== true ||
    claims.nonce !== expectedNonce
  ) {
    return yield* new LoginError({ provider: 'google', code: 'google_invalid_id_token' });
  }

  const email = claims.email.toLowerCase();
  const hostedDomain = hostedDomainClaim(claims);
  if (!isGoogleAuthoritativeForEmail(email, hostedDomain)) {
    return yield* new LoginError({ provider: 'google', code: 'google_email_not_authoritative' });
  }

  return {
    provider: 'google',
    subject: claims.sub,
    email,
    name: typeof claims.name === 'string' ? claims.name : null,
    hostedDomain,
  } satisfies GoogleOAuthIdentity;
});

/**
 * Builds the error for a failed Google exchange from the raw library error, keeping only its
 * sanitized description.
 */
function callbackFailed(error: unknown): LoginError {
  return new LoginError({
    provider: 'google',
    code: 'google_callback_failed',
    cause: sanitizeErrorCause(error),
  });
}

/**
 * The Google OAuth client id and secret. A provider that is not fully configured keeps the raw
 * values: the first unusable one makes Google refuse the request.
 */
function googleCredentials(settings: WebSettings): {
  clientId: string;
  clientSecret: Redacted.Redacted;
} {
  return Option.getOrElse(settings.google, () => ({
    clientId: settings.env.GOOGLE_CLIENT_ID,
    clientSecret: Redacted.make(settings.env.GOOGLE_CLIENT_SECRET),
  }));
}

/**
 * Returns the absolute Google OAuth callback URL.
 */
function googleRedirectUri(settings: WebSettings): string {
  return new URL('/api/auth/google/callback', settings.appPublicUrl).toString();
}

/**
 * Requires provider metadata to include a needed endpoint.
 */
const requireEndpoint = Effect.fnUntraced(function* (
  endpoint: string | undefined,
  errorCode: string,
) {
  if (endpoint === undefined) {
    return yield* new LoginError({ provider: 'google', code: errorCode });
  }

  return endpoint;
});

/**
 * Returns the normalized Google hosted domain claim, when one was issued.
 */
function hostedDomainClaim(claims: oauth.IDToken): string | null {
  return typeof claims.hd === 'string' && claims.hd.trim() !== '' ? claims.hd.toLowerCase() : null;
}

/**
 * Returns whether Google is authoritative for the asserted email address.
 */
function isGoogleAuthoritativeForEmail(email: string, hostedDomain: string | null): boolean {
  return email.endsWith('@gmail.com') || hostedDomain !== null;
}

import { Effect, Redacted, Schema } from 'effect';
import * as oauth from 'oauth4webapi';

import type { OAuthFetch } from './issuer-http.server.ts';

import { sanitizeErrorCause } from './error-cause.server.ts';
import { IssuerHttp } from './issuer-http.server.ts';
import { LoginError } from './login-error.server.ts';
import { LoginRejected } from './login-rejection.server.ts';
import { OidcDiscovery } from './oidc-discovery.server.ts';

/**
 * Token endpoint client authentication methods supported for client secrets.
 */
export type OidcTokenAuthMethod = 'client_secret_basic' | 'client_secret_post';

/**
 * Generic OpenID Connect provider configuration shared by every OIDC identity provider.
 */
export type OidcProviderConfig = {
  /**
   * Dashboard provider identifier, used in routes, cookies, identities and audit events.
   */
  id: string;

  /**
   * Human-readable provider name.
   */
  label: string;

  /**
   * Exact issuer identifier; discovery metadata must report this value verbatim.
   */
  issuer: string;

  /**
   * OIDC client identifier.
   */
  clientId: string;

  /**
   * OIDC client secret, never logged.
   */
  clientSecret: Redacted.Redacted;

  /**
   * Scopes requested at the authorization endpoint.
   */
  scopes: ReadonlyArray<string>;

  /**
   * How the client secret is sent to the token endpoint.
   */
  tokenAuthMethod: OidcTokenAuthMethod;

  /**
   * Allowed connection prefixes of the `sub` claim (the text before the first `|`); an empty list
   * allows every connection.
   */
  allowedConnections: ReadonlyArray<string>;

  /**
   * Maximum accepted authentication age in seconds, sent as `max_age` and enforced against the ID
   * token `auth_time` claim.
   */
  maxAgeSeconds: number;
};

/**
 * Verified identity returned by a generic OIDC callback.
 */
export type OidcIdentity = {
  /**
   * Stable subject claim.
   */
  subject: string;

  /**
   * Verified lowercase email address.
   */
  email: string;

  /**
   * Optional display name from the name or preferred_username claim.
   */
  name: string | null;

  /**
   * Identity provider session identifier (`sid` claim), when issued.
   */
  sessionId: string | null;

  /**
   * Unix timestamp of the user's authentication at the provider (`auth_time`).
   */
  authTime: number;
};

/**
 * Authorization request parameters and the callback state to persist.
 */
type OidcAuthorization = {
  /**
   * Provider authorization URL to redirect the browser to.
   */
  url: URL;

  /**
   * CSRF state value expected in the callback.
   */
  state: string;

  /**
   * PKCE code verifier used for token exchange.
   */
  codeVerifier: string;

  /**
   * Nonce expected in the ID token.
   */
  nonce: string;
};

/**
 * Upper bound for every outbound request to the identity provider.
 */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Returns the absolute callback URL for an OIDC provider.
 */
export function oidcRedirectUri(
  config: Pick<OidcProviderConfig, 'id'>,
  appPublicUrl: string,
): string {
  return new URL(`/api/auth/${config.id}/callback`, appPublicUrl).toString();
}

/**
 * Schema for reading the `alg` field of an ID token protected header.
 */
const IdTokenHeaderAlgSchema = Schema.fromJsonString(
  Schema.Struct({
    /**
     * JWS signature algorithm declared in the token header.
     */
    alg: Schema.optional(Schema.Unknown),
  }),
);

/**
 * Decoder for reading the `alg` claim of an ID token header JSON string.
 */
const decodeIdTokenHeaderAlg = Schema.decodeUnknownSync(IdTokenHeaderAlgSchema);

/**
 * Positional argument tuple for {@link verifyOidcCallback}.
 */
type VerifyOidcCallbackArgs = [
  config: OidcProviderConfig,
  appPublicUrl: string,
  request: Request,
  codeVerifier: string,
  expectedState: string,
  expectedNonce: string,
];

/**
 * Creates an authorization URL with PKCE S256, state and nonce. With `forceLogin`, `prompt=login`
 * makes the provider ask the user to authenticate again.
 */
export const createOidcAuthorization = Effect.fn('Oidc.createOidcAuthorization')(function* (
  config: OidcProviderConfig,
  appPublicUrl: string,
  options: { forceLogin?: boolean } = {},
) {
  const as = yield* (yield* OidcDiscovery).discover(config);
  if (as.authorization_endpoint === undefined) {
    return yield* new LoginError({
      provider: config.id,
      code: `${config.id}_authorization_failed`,
    });
  }

  const state = oauth.generateRandomState();
  const codeVerifier = oauth.generateRandomCodeVerifier();
  const nonce = oauth.generateRandomNonce();
  const codeChallenge = yield* Effect.promise(() => oauth.calculatePKCECodeChallenge(codeVerifier));

  const url = new URL(as.authorization_endpoint);
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', oidcRedirectUri(config, appPublicUrl));
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', config.scopes.join(' '));
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('max_age', String(config.maxAgeSeconds));
  if (options.forceLogin === true) {
    url.searchParams.set('prompt', 'login');
  }

  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');

  return { url, state, codeVerifier, nonce } satisfies OidcAuthorization;
});

/**
 * Validates an OIDC callback and returns the verified provider identity.
 *
 * The code is exchanged over TLS with the discovered token endpoint, and the returned ID token is
 * validated for issuer, audience, expiry and nonce as OpenID Connect Core 3.1.3.7 allows for direct
 * token endpoint responses. Requires a verified email; falls back to the userinfo endpoint (with
 * the subject cross-checked) when the ID token omits email claims.
 *
 * Every request to the provider (token, JWKS for the application-level signature, userinfo) is made
 * by `oauth4webapi` with the trusted issuer fetch of `IssuerHttp`.
 */
export const verifyOidcCallback = Effect.fn('Oidc.verifyOidcCallback')(function* (
  ...[
    config,
    appPublicUrl,
    request,
    codeVerifier,
    expectedState,
    expectedNonce,
  ]: VerifyOidcCallbackArgs
) {
  const as = yield* (yield* OidcDiscovery).discover(config);
  const fetch = yield* (yield* IssuerHttp).oauthFetch;
  const client: oauth.Client = { client_id: config.clientId };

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
        selectClientAuthentication(config),
        callbackParameters,
        oidcRedirectUri(config, appPublicUrl),
        codeVerifier,
        { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), [oauth.customFetch]: fetch },
      );
      const tokens = await oauth.processAuthorizationCodeResponse(as, client, response, {
        expectedNonce,
        maxAge: config.maxAgeSeconds,
        requireIdToken: true,
      });
      assertAsymmetricIdToken(tokens.id_token);
      await oauth.validateApplicationLevelSignature(as, response, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        [oauth.customFetch]: fetch,
      });

      return tokens;
    },
    catch: (error) =>
      new LoginError({
        provider: config.id,
        code: `${config.id}_callback_failed`,
        cause: sanitizeErrorCause(error),
      }),
  });
  const validated = yield* requireValidIdTokenClaims(
    config,
    oauth.getValidatedIdTokenClaims(tokenResponse),
    expectedNonce,
  );
  if (!isAllowedConnection(config.allowedConnections, validated.sub)) {
    return yield* new LoginRejected({ reason: 'connection_not_allowed' });
  }

  const profile = yield* resolveOidcProfile({
    config,
    as,
    client,
    fetch,
    accessToken: tokenResponse.access_token,
    claims: validated,
  });
  return {
    subject: validated.sub,
    email: profile.email,
    name: profile.name,
    sessionId:
      typeof validated.claims.sid === 'string' && validated.claims.sid !== ''
        ? validated.claims.sid
        : null,
    authTime: validated.authTime,
  } satisfies OidcIdentity;
});

/**
 * Validated core claims required on every OIDC ID token.
 */
type ValidatedIdTokenClaims = {
  /**
   * Full validated ID token claim set returned by `oauth4webapi`.
   */
  claims: oauth.IDToken;

  /**
   * Non-empty subject identifier.
   */
  sub: string;

  /**
   * Finite Unix authentication timestamp.
   */
  authTime: number;
};

/**
 * Validates required ID token claims (subject, issuer, nonce and authentication time).
 */
const requireValidIdTokenClaims = Effect.fnUntraced(function* (
  config: OidcProviderConfig,
  claims: oauth.IDToken | undefined,
  expectedNonce: string,
) {
  if (
    claims === undefined ||
    typeof claims.sub !== 'string' ||
    claims.sub === '' ||
    claims.iss !== config.issuer ||
    claims.nonce !== expectedNonce ||
    typeof claims.auth_time !== 'number' ||
    !Number.isFinite(claims.auth_time)
  ) {
    return yield* new LoginError({ provider: config.id, code: `${config.id}_invalid_id_token` });
  }

  return { claims, sub: claims.sub, authTime: claims.auth_time } satisfies ValidatedIdTokenClaims;
});

/**
 * Resolves the verified email address and display name from ID token claims or the userinfo
 * endpoint.
 */
const resolveOidcProfile = Effect.fnUntraced(function* (input: {
  config: OidcProviderConfig;
  as: oauth.AuthorizationServer;
  client: oauth.Client;
  fetch: OAuthFetch;
  accessToken: string;
  claims: ValidatedIdTokenClaims;
}) {
  const { config, as, client, fetch, accessToken, claims: validated } = input;
  let email: unknown = validated.claims.email;
  let emailVerified: unknown = validated.claims.email_verified;
  let name = displayName(validated.claims);
  if (typeof email !== 'string' || typeof emailVerified !== 'boolean') {
    const userInfo = yield* fetchUserInfo({
      config,
      as,
      client,
      fetch,
      accessToken,
      expectedSubject: validated.sub,
    });
    email = userInfo.email;
    emailVerified = userInfo.email_verified;
    name ??= displayName(userInfo);
  }

  if (typeof email !== 'string' || email.trim() === '' || emailVerified !== true) {
    return yield* new LoginRejected({ reason: 'email_not_verified' });
  }

  return { email: email.trim().toLowerCase(), name };
});

/**
 * Builds the configured client secret authentication for the token endpoint.
 */
function selectClientAuthentication(config: OidcProviderConfig): oauth.ClientAuth {
  const secret = Redacted.value(config.clientSecret);
  return config.tokenAuthMethod === 'client_secret_post'
    ? oauth.ClientSecretPost(secret)
    : oauth.ClientSecretBasic(secret);
}

/**
 * Rejects ID tokens that are not asymmetrically signed. HMAC tokens would be keyed with the client
 * secret and cannot be checked against the JWKS.
 */
function assertAsymmetricIdToken(idToken: string | undefined): void {
  const [encodedHeader] = (idToken ?? '').split('.');
  let alg: unknown;
  try {
    alg = decodeIdTokenHeaderAlg(
      atob((encodedHeader ?? '').replaceAll('-', '+').replaceAll('_', '/')),
    ).alg;
  } catch {
    throw new Error('id_token_header_invalid');
  }

  if (
    typeof alg !== 'string' ||
    alg === '' ||
    alg.toLowerCase() === 'none' ||
    alg.toUpperCase().startsWith('HS')
  ) {
    throw new Error('id_token_alg_not_asymmetric');
  }
}

/**
 * Returns whether the connection named by the `sub` prefix is permitted.
 */
function isAllowedConnection(allowedConnections: ReadonlyArray<string>, subject: string): boolean {
  if (allowedConnections.length === 0) {
    return true;
  }

  const separator = subject.indexOf('|');
  return separator > 0 && allowedConnections.includes(subject.slice(0, separator).toLowerCase());
}

/**
 * Loads userinfo claims, requiring the subject to match the ID token subject.
 */
const fetchUserInfo = Effect.fnUntraced(function* (input: {
  config: OidcProviderConfig;
  as: oauth.AuthorizationServer;
  client: oauth.Client;
  fetch: OAuthFetch;
  accessToken: string;
  expectedSubject: string;
}) {
  const { config, as, client, fetch, accessToken, expectedSubject } = input;
  if (as.userinfo_endpoint === undefined) {
    return yield* new LoginRejected({ reason: 'email_not_verified' });
  }

  return yield* Effect.tryPromise({
    try: async () => {
      const response = await oauth.userInfoRequest(as, client, accessToken, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        [oauth.customFetch]: fetch,
      });
      return oauth.processUserInfoResponse(as, client, expectedSubject, response);
    },
    catch: (error) =>
      new LoginError({
        provider: config.id,
        code: `${config.id}_userinfo_failed`,
        cause: sanitizeErrorCause(error),
      }),
  });
});

/**
 * Reads a display name from the name or preferred_username claim.
 */
function displayName(claims: oauth.IDToken | oauth.UserInfoResponse): string | null {
  for (const value of [claims.name, claims.preferred_username]) {
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim();
    }
  }

  return null;
}

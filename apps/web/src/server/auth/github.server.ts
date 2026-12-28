import { Effect, Option, Redacted, Schema } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';
import * as oauth from 'oauth4webapi';

import type { WebSettings } from '../runtime/config.server.ts';

import { WebConfig } from '../runtime/config.server.ts';
import { sanitizeErrorCause } from './error-cause.server.ts';
import { LoginError } from './login-error.server.ts';

/**
 * Upper bound for every outbound request to GitHub.
 */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Lowest HTTP status that counts as a successful GitHub API answer.
 */
const HTTP_SUCCESS_MIN_STATUS = 200;

/**
 * First HTTP status that does not count as a successful GitHub API answer.
 */
const HTTP_SUCCESS_MAX_STATUS_EXCLUSIVE = 300;

/**
 * Static GitHub OAuth authorization server metadata.
 */
const githubAuthorizationServer: oauth.AuthorizationServer = {
  /**
   * GitHub OAuth issuer identifier.
   */
  issuer: 'https://github.com',

  /**
   * GitHub OAuth authorization endpoint.
   */
  authorization_endpoint: 'https://github.com/login/oauth/authorize',

  /**
   * GitHub OAuth token endpoint.
   */
  token_endpoint: 'https://github.com/login/oauth/access_token',

  /**
   * GitHub OAuth supports PKCE with S256 challenges.
   */
  code_challenge_methods_supported: ['S256'],
};

/**
 * Verified identity returned by GitHub's OAuth callback.
 */
export type GitHubOAuthIdentity = {
  /**
   * Dashboard login provider.
   */
  provider: 'github';

  /**
   * Stable GitHub numeric user id as a string.
   */
  subject: string;

  /**
   * Verified lowercase primary email address.
   */
  email: string;

  /**
   * Optional GitHub profile name.
   */
  name: string | null;
};

/**
 * Creates a GitHub OAuth authorization URL and matching PKCE callback state.
 */
export const createGitHubAuthorization = Effect.fn('GitHub.createGitHubAuthorization')(
  function* () {
    const settings = yield* WebConfig;
    const state = oauth.generateRandomState();
    const codeVerifier = oauth.generateRandomCodeVerifier();
    const codeChallenge = yield* Effect.promise(() =>
      oauth.calculatePKCECodeChallenge(codeVerifier),
    );

    const url = new URL(
      githubAuthorizationServer.authorization_endpoint ??
        'https://github.com/login/oauth/authorize',
    );
    url.searchParams.set('client_id', githubCredentials(settings).clientId);
    url.searchParams.set('redirect_uri', githubRedirectUri(settings));
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'read:user user:email');
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');

    return { url, state, codeVerifier, nonce: null };
  },
);

/**
 * Validates a GitHub OAuth callback and returns the verified provider identity.
 *
 * GitHub is a fixed host: `oauth4webapi` makes the token request with its default `fetch`, and the
 * two API reads go through the plain `HttpClient` (`layerHttpClient`, no trace headers), never
 * through a configured URL.
 */
export const verifyGitHubCallback = Effect.fn('GitHub.verifyGitHubCallback')(function* (
  request: Request,
  codeVerifier: string,
  expectedState: string,
) {
  const settings = yield* WebConfig;
  const credentials = githubCredentials(settings);
  const tokenResponse = yield* Effect.tryPromise({
    try: async () => {
      const client: oauth.Client = { client_id: credentials.clientId };
      const callbackParameters = oauth.validateAuthResponse(
        githubAuthorizationServer,
        client,
        new URL(request.url),
        expectedState,
      );
      const response = await oauth.authorizationCodeGrantRequest(
        githubAuthorizationServer,
        client,
        oauth.ClientSecretPost(Redacted.value(credentials.clientSecret)),
        callbackParameters,
        githubRedirectUri(settings),
        codeVerifier,
        { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
      );
      return oauth.processAuthorizationCodeResponse(githubAuthorizationServer, client, response);
    },
    catch: (error) =>
      new LoginError({
        provider: 'github',
        code: 'github_callback_failed',
        cause: sanitizeErrorCause(error),
      }),
  });
  const profile = yield* fetchGitHubJson(
    'https://api.github.com/user',
    tokenResponse.access_token,
    'github_user_failed',
  );
  const emails = yield* fetchGitHubJson(
    'https://api.github.com/user/emails',
    tokenResponse.access_token,
    'github_email_failed',
  );
  if (!isGitHubUser(profile)) {
    return yield* new LoginError({ provider: 'github', code: 'github_invalid_user' });
  }

  const primaryEmail = Array.isArray(emails) ? emails.find(isVerifiedPrimaryEmail) : undefined;
  if (primaryEmail === undefined) {
    return yield* new LoginError({ provider: 'github', code: 'github_no_verified_email' });
  }

  return {
    provider: 'github',
    subject: String(profile.id),
    email: primaryEmail.email.toLowerCase(),
    name: typeof profile.name === 'string' ? profile.name : null,
  } satisfies GitHubOAuthIdentity;
});

/**
 * Fetches a GitHub API JSON document with bearer-token authentication. Any failure, including a
 * non-2xx answer (a redirect among them, which is never followed), becomes the given code with a
 * sanitized cause that never contains the token.
 */
const fetchGitHubJson = Effect.fnUntraced(function* (
  url: string,
  accessToken: string,
  errorCode: string,
) {
  /**
   * Builds the login error for this API call, with a sanitized cause when there is one.
   */
  const failure = (cause?: unknown) =>
    cause === undefined
      ? new LoginError({ provider: 'github', code: errorCode })
      : new LoginError({
          provider: 'github',
          code: errorCode,
          cause: sanitizeErrorCause(cause),
        });
  const client = yield* HttpClient.HttpClient;

  // One timeout covers sending the request, the status check and reading the body. A host that
  // answers the headers and then stalls is cut off too, and interrupting the read cancels the body.
  return yield* Effect.gen(function* () {
    const response = yield* client.execute(
      HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeaders({
          Accept: 'application/vnd.github+json',
          'User-Agent': 'tarlane-dashboard',
        }),
        HttpClientRequest.bearerToken(accessToken),
      ),
    );
    if (
      response.status < HTTP_SUCCESS_MIN_STATUS ||
      response.status >= HTTP_SUCCESS_MAX_STATUS_EXCLUSIVE
    ) {
      return yield* failure(new Error(errorCode));
    }

    return yield* response.json;
  }).pipe(
    // A redirect is never followed. The 3xx answer comes back and fails above, so the token stays
    // with GitHub.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'manual' }),
    Effect.timeout(REQUEST_TIMEOUT_MS),
    Effect.mapError((error) => (Schema.is(LoginError)(error) ? error : failure(error))),
  );
});

/**
 * The GitHub OAuth client id and secret. A provider that is not fully configured keeps the raw
 * values, as before: GitHub refuses the request.
 */
function githubCredentials(settings: WebSettings): {
  clientId: string;
  clientSecret: Redacted.Redacted;
} {
  return Option.getOrElse(settings.github, () => ({
    clientId: settings.env.GITHUB_CLIENT_ID,
    clientSecret: Redacted.make(settings.env.GITHUB_CLIENT_SECRET),
  }));
}

/**
 * Returns the absolute GitHub OAuth callback URL.
 */
function githubRedirectUri(settings: WebSettings): string {
  return new URL('/api/auth/github/callback', settings.appPublicUrl).toString();
}

/**
 * Returns whether an unknown response body is a valid GitHub user profile.
 */
function isGitHubUser(value: unknown): value is { id: number; name?: unknown } {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  return typeof (value as { id?: unknown }).id === 'number';
}

/**
 * Returns whether an unknown email entry is the verified primary GitHub email.
 */
function isVerifiedPrimaryEmail(
  value: unknown,
): value is { email: string; primary: true; verified: true } {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as { email?: unknown; primary?: unknown; verified?: unknown };
  return (
    typeof candidate.email === 'string' && candidate.primary === true && candidate.verified === true
  );
}

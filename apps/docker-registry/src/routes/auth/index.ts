import { Ids } from '@tarlane/crypto';
import { DateTime, Effect, Schema } from 'effect';

import type { DockerRoute } from '../../runtime/http.ts';

import { issueBearerToken } from '../../auth/bearer.ts';
import { tokenResponseHeaders } from '../../auth/challenge.ts';
import {
  authenticateCredential,
  extractBasicCredentials,
  touchCredentialLastUsed,
} from '../../auth/credentials.ts';
import { readRequestBody } from '../../http/body.ts';
import { DockerConfig } from '../../runtime/config.ts';
import { DockerRegistryError } from '../../runtime/errors.ts';
import { webRequest } from '../../runtime/request.ts';

/**
 * Encodes one bearer token access entry as JSON.
 */
const DockerAccessSchema = Schema.Struct({
  /**
   * Scope entity type: `repository` or `registry`.
   */
  type: Schema.String,

  /**
   * Repository name or `catalog`.
   */
  name: Schema.String,

  /**
   * Allowed actions for the scope entry.
   */
  actions: Schema.Array(Schema.String),
});

/**
 * Encodes the Docker bearer token response JSON body.
 */
const encodeBearerTokenResponse = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      /**
       * Issued bearer token string.
       */
      token: Schema.String,

      /**
       * OAuth2-compatible alias of the issued bearer token.
       */
      access_token: Schema.String,

      /**
       * Token lifetime in seconds.
       */
      expires_in: Schema.Number,

      /**
       * ISO-8601 timestamp when the token was issued.
       */
      issued_at: Schema.String,

      /**
       * Granted access entries embedded in the token.
       */
      access: Schema.Array(DockerAccessSchema),
    }),
  ),
);

/**
 * Encodes the OAuth2 password-grant bearer token response JSON body.
 */
const encodeOAuthTokenResponse = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      /**
       * Issued bearer token string.
       */
      token: Schema.String,

      /**
       * OAuth2-compatible alias of the issued bearer token.
       */
      access_token: Schema.String,

      /**
       * OAuth2 token type, always `Bearer`.
       */
      token_type: Schema.String,

      /**
       * Token lifetime in seconds.
       */
      expires_in: Schema.Number,

      /**
       * ISO-8601 timestamp when the token was issued.
       */
      issued_at: Schema.String,

      /**
       * Space-separated summary of granted scopes.
       */
      scope: Schema.String,

      /**
       * Granted access entries embedded in the token.
       */
      access: Schema.Array(DockerAccessSchema),
    }),
  ),
);

/**
 * Docker token service route: `GET` and `POST /v2/token`. `HEAD` is refused: it would issue and
 * store a token the client never receives.
 */
export const authRoute: DockerRoute = (method, path) =>
  path === '/v2/token' && (method === 'GET' || method === 'POST') ? exchangeToken : null;

/**
 * Exchanges Docker Basic credentials for a short-lived bearer token.
 */
const exchangeToken = Effect.gen(function* () {
  const request = yield* webRequest;
  const { tokenRealm } = yield* DockerConfig;
  const unauthorized = DockerRegistryError.create(401, 'UNAUTHORIZED', 'authentication required', {
    headers: { 'WWW-Authenticate': `Basic realm="${tokenRealm}"` },
  });
  if (request.method === 'POST' && isFormRequest(request)) {
    return yield* exchangeOAuthForm(request);
  }

  const authorization = request.headers.get('Authorization');
  if (authorization === null) {
    return yield* anonymousTokenResponse();
  }

  const basic = extractBasicCredentials(authorization);
  if (basic === null) {
    return yield* unauthorized;
  }

  const credential = yield* authenticateCredential(basic.password, request);
  if (credential === null) {
    return yield* unauthorized;
  }

  const scopes = requestedScopes(new URL(request.url).searchParams.getAll('scope'));
  if (scopes === null) {
    return yield* DockerRegistryError.create(400, 'DENIED', 'too many requested scopes');
  }

  yield* touchCredentialLastUsed(credential.id);
  const issued = yield* issueBearerToken(credential.id, scopes);
  return new Response(
    encodeBearerTokenResponse({
      token: issued.token,
      access_token: issued.accessToken,
      expires_in: issued.expiresIn,
      issued_at: issued.issuedAt,
      access: issued.access,
    }),
    {
      status: 200,
      headers: tokenResponseHeaders(),
    },
  );
});

/**
 * Largest form-encoded token request body accepted from unauthenticated callers.
 */
const MAX_TOKEN_FORM_BYTES = 64 * 1024;

/**
 * Maximum number of scope tokens accepted on a single token exchange request.
 */
const MAX_REQUESTED_SCOPES = 32;

/**
 * OAuth2 grant types the token endpoint accepts in form-encoded POSTs.
 */
const PASSWORD_GRANT = 'password';

/**
 * Exchanges an OAuth2 form-encoded token request.
 *
 * Containerd-based clients (BuildKit, buildx, nerdctl, Kubernetes nodes) POST `grant_type=password`
 * with the username and password in the form and only fall back to GET on 404 or 405, so ignoring
 * the form would hand them a token that grants nothing. Refresh tokens are never issued, so only
 * the password grant is supported. Scopes may be space-separated or repeated.
 */
const exchangeOAuthForm = Effect.fnUntraced(function* (request: Request) {
  const body = yield* readRequestBody(request, MAX_TOKEN_FORM_BYTES).pipe(
    Effect.catchTags({
      BodyTooLarge: () => Effect.succeed('too_large' as const),
      BodyUnreadable: () => Effect.succeed('unreadable' as const),
    }),
  );
  if (body === 'too_large') {
    return oauthErrorResponse(413, 'invalid_request', 'request body exceeds the maximum size');
  }

  if (body === 'unreadable') {
    return oauthErrorResponse(400, 'invalid_request', 'request body could not be read');
  }

  const form = new URLSearchParams(new TextDecoder().decode(body));
  const grantType = form.get('grant_type');
  if (grantType !== PASSWORD_GRANT) {
    return oauthErrorResponse(
      400,
      'unsupported_grant_type',
      'only the password grant is supported',
    );
  }

  const password = form.get('password');
  if (form.get('username') === null || password === null || password.length === 0) {
    return oauthErrorResponse(400, 'invalid_request', 'username and password are required');
  }

  const credential = yield* authenticateCredential(password, request);
  if (credential === null) {
    return oauthErrorResponse(401, 'invalid_grant', 'invalid username or password');
  }

  const scopes = requestedScopes([
    ...form.getAll('scope'),
    ...new URL(request.url).searchParams.getAll('scope'),
  ]);
  if (scopes === null) {
    return oauthErrorResponse(400, 'invalid_scope', 'too many requested scopes');
  }

  yield* touchCredentialLastUsed(credential.id);
  const issued = yield* issueBearerToken(credential.id, scopes);
  return new Response(
    encodeOAuthTokenResponse({
      token: issued.token,
      access_token: issued.accessToken,
      token_type: 'Bearer',
      expires_in: issued.expiresIn,
      issued_at: issued.issuedAt,
      scope: issued.access
        .map((access) => `${access.type}:${access.name}:${access.actions.join(',')}`)
        .join(' '),
      access: issued.access,
    }),
    { status: 200, headers: tokenResponseHeaders() },
  );
});

/**
 * Splits and deduplicates requested scopes, which clients send as repeated parameters or as one
 * space-separated value copied from the challenge. Returns null when the raw scope token count
 * exceeds {@link MAX_REQUESTED_SCOPES}.
 */
function requestedScopes(values: Array<string>): Array<string> | null {
  const unique = new Set<string>();
  let count = 0;
  for (const value of values) {
    for (const scope of value.split(' ')) {
      if (scope.length === 0) {
        continue;
      }

      count += 1;
      if (count > MAX_REQUESTED_SCOPES) {
        return null;
      }

      unique.add(scope);
    }
  }

  return [...unique];
}

/**
 * Checks whether a request carries an OAuth2 form body.
 */
function isFormRequest(request: Request): boolean {
  return (
    request.headers
      .get('Content-Type')
      ?.toLowerCase()
      .startsWith('application/x-www-form-urlencoded') ?? false
  );
}

/**
 * Builds an RFC 6749 token error response.
 */
function oauthErrorResponse(status: number, error: string, description: string): Response {
  return new Response(JSON.stringify({ error, error_description: description }), {
    status,
    headers: tokenResponseHeaders(),
  });
}

/**
 * Lifetime of the anonymous token, in seconds. The token is never stored, so it only needs to last
 * through one handshake.
 */
const ANONYMOUS_TOKEN_TTL_SECONDS = 5 * 60;

/**
 * Returns a token for anonymous clients that follow the bearer challenge.
 *
 * The token grants no scopes and is not stored: it only lets Docker clients complete the token
 * handshake so anonymous pulls of public repositories work, and private requests still fail with an
 * authentication error.
 */
const anonymousTokenResponse = Effect.fnUntraced(function* () {
  const ids = yield* Ids;
  const token = `anonymous-${yield* ids.uuid}`;
  const issuedAt = DateTime.formatIso(yield* DateTime.now);
  return new Response(
    encodeBearerTokenResponse({
      token,
      access_token: token,
      expires_in: ANONYMOUS_TOKEN_TTL_SECONDS,
      issued_at: issuedAt,
      access: [],
    }),
    {
      status: 200,
      headers: tokenResponseHeaders(),
    },
  );
});

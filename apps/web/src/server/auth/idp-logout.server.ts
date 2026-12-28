import { Effect, Option, Result } from 'effect';

import type { WebSettings } from '../runtime/config.server.ts';
import type { SubjectIdentifier } from './idp-logout-http.server.ts';
import type { KeyResolver, VerifiedLogoutClaims } from './logout-token.server.ts';
import type { OidcProviderConfig } from './oidc.server.ts';

import { WebConfig } from '../runtime/config.server.ts';
import { CurrentRequest } from '../runtime/request.server.ts';
import { IdpLogout } from '../services/idp-logout.service.ts';
import { nowSeconds } from '../utils.server.ts';
import {
  bearerToken,
  finishLogout,
  logRejection,
  methodNotAllowed,
  noStoreRecord,
  parseSubjectIdentifier,
  plain,
  readLimitedText,
  readLogoutToken,
  rejectLogout,
  serverError,
  unauthorized,
} from './idp-logout-http.server.ts';
import {
  assertLogoutTokenHeader,
  Jwks,
  verifyAuth0LogoutToken,
  verifyOktaRevocationToken,
} from './logout-token.server.ts';
import { OidcDiscovery } from './oidc-discovery.server.ts';
import { normalizeOktaIssuer } from './oidc-providers.server.ts';

/**
 * Route path of the Okta Global Token Revocation endpoint.
 */
const OKTA_GLOBAL_TOKEN_REVOCATION_PATH = '/api/auth/okta/global-token-revocation';

/**
 * Body of the 404 response for a disabled feature, an unconfigured provider or an unknown user.
 */
const NOT_FOUND_TEXT = 'Not found';

/**
 * Matches the trailing slashes that an issuer may carry and that comparison ignores.
 */
const TRAILING_SLASHES_PATTERN = /\/+$/u;

/**
 * Okta Universal Logout settings resolved from the environment.
 */
type OktaLogoutConfig = {
  /**
   * Okta OIDC provider configuration used for sign in.
   */
  provider: OidcProviderConfig;

  /**
   * Exact org issuer that signs revocation requests.
   */
  issuer: string;

  /**
   * Exact endpoint URL that Okta registered and uses as the token audience.
   */
  endpointUrl: string;

  /**
   * Whether the user's npm tokens and Docker credentials are also revoked.
   */
  revokeRegistryTokens: boolean;
};

/**
 * Handles an Auth0 OpenID Connect Back-Channel Logout request.
 *
 * Answers 404 when the feature or the provider is not configured, 405 for non-POST methods, 400
 * `invalid_request` for malformed or unverifiable tokens, 500 for infrastructure failures
 * (including signing keys that cannot be loaded, which Auth0 may retry), and 200 otherwise
 * (including for unknown sessions and replayed tokens). Cookies are never read. Nothing fails:
 * every outcome is a `Response`.
 */
export const handleAuth0BackchannelLogout = Effect.fn('auth.handleAuth0BackchannelLogout')(
  function* () {
    const settings = yield* WebConfig;
    const request = yield* (yield* CurrentRequest).request;
    const config = settings.idpLogout.auth0BackchannelEnabled
      ? Option.getOrNull(settings.auth0)
      : null;
    if (config === null) {
      return plain(404, NOT_FOUND_TEXT);
    }

    if (request.method !== 'POST') {
      return methodNotAllowed();
    }

    const idp = yield* IdpLogout;

    return yield* Effect.gen(function* () {
      const token = yield* readLogoutToken(request);
      if (token === null) {
        return yield* rejectLogout('auth0', 'invalid_request_body', 400);
      }

      // Cheap checks first, so garbage never triggers discovery or a key fetch.
      yield* assertLogoutTokenHeader(token, 'auth0');
      const verified = yield* verifyWithJwks(config, (keys) =>
        verifyAuth0LogoutToken({ token, issuer: config.issuer, clientId: config.clientId, keys }),
      );
      const outcome = yield* idp.applyAuth0Logout({
        issuer: config.issuer,
        jti: verified.jti,
        iat: verified.iat,
        exp: verified.exp,
        sid: verified.sid,
        sub: verified.sub,
        now: yield* nowSeconds,
      });
      return yield* finishLogout(
        'auth0',
        outcome,
        new Response(null, { status: 200, headers: noStoreRecord() }),
      );
    }).pipe(
      Effect.catchTag('LogoutTokenError', (error) =>
        rejectLogout('auth0', error.reason, 400, error),
      ),
      Effect.catchCause((cause) => serverError('auth0', cause)),
    );
  },
);

/**
 * Handles an Okta Universal Logout (Global Token Revocation) request.
 *
 * Answers 404 when the feature or the provider is not configured or when no dashboard user matches,
 * 405 for non-POST methods, 401 for a missing or invalid signed token, 400 for a malformed body,
 * 500 for infrastructure failures (including signing keys that cannot be loaded), and 204 otherwise
 * (including for replayed tokens). Cookies are never read. Nothing fails: every outcome is a
 * `Response`.
 *
 * The token identifier is recorded as pending right after verification, before the body is parsed,
 * so a captured token cannot be retried with another subject after a 400 or 404 (those mark it
 * completed). The resolved user is bound to the pending record, and the revocation batch marks it
 * completed atomically. If a step fails with a server error the record stays pending, and Okta's
 * retry repeats the revocation for the bound user; only a completed identifier is acknowledged with
 * 204 without acting.
 */
export const handleOktaGlobalTokenRevocation = Effect.fn('auth.handleOktaGlobalTokenRevocation')(
  function* () {
    const settings = yield* WebConfig;
    const request = yield* (yield* CurrentRequest).request;
    const config = getOktaLogoutConfig(settings);
    if (config === null) {
      return plain(404, NOT_FOUND_TEXT);
    }

    if (request.method !== 'POST') {
      return methodNotAllowed();
    }

    const idp = yield* IdpLogout;

    return yield* Effect.gen(function* () {
      const token = bearerToken(request);
      if (token === null) {
        return unauthorized(false);
      }

      // Cheap checks first, so garbage never triggers discovery or a key fetch.
      const verification = yield* Effect.result(
        assertLogoutTokenHeader(token, 'okta').pipe(
          Effect.andThen(
            verifyWithJwks(
              config.provider,
              (keys) =>
                verifyOktaRevocationToken({
                  token,
                  issuer: config.issuer,
                  endpointUrl: config.endpointUrl,
                  clientId: config.provider.clientId,
                  keys,
                }),
              config.issuer,
            ),
          ),
        ),
      );
      if (Result.isFailure(verification)) {
        const error = verification.failure;
        if (error._tag === 'LogoutTokenError') {
          yield* logRejection('okta', error.reason, error);

          return unauthorized(true);
        }

        // The signing keys could not be loaded: a server error, which Okta may retry.
        return yield* error;
      }

      const verified: VerifiedLogoutClaims = verification.success;
      const now = yield* nowSeconds;
      const key = { provider: 'okta', issuer: config.issuer, jti: verified.jti } as const;
      const claim = yield* idp.claimJti({ ...key, exp: verified.exp, now });
      if (claim.state === 'completed') {
        return yield* finishLogout(
          'okta',
          { replayed: true, sessionsRevoked: 0, tokensRevoked: 0 },
          new Response(null, { status: 204, headers: noStoreRecord() }),
        );
      }

      let target = claim.state === 'pending' ? claim.target : null;
      if (target === null) {
        const body = yield* readLimitedText(request);
        const subject = body === null ? null : parseSubjectIdentifier(body);
        if (subject === null) {
          // Answered definitively. The identifier stays consumed, so the token cannot be retried
          // with another subject.
          yield* idp.completeJti(key);

          return yield* rejectLogout('okta', 'invalid_subject_identifier', 400);
        }

        const userId = yield* resolveOktaUser(idp, config, subject);
        if (userId === null) {
          yield* idp.completeJti(key);
          yield* logRejection('okta', 'unknown_user');

          return plain(404, NOT_FOUND_TEXT);
        }

        // The first request to bind a user wins, so a retry cannot steer the same token to
        // someone else.
        target = yield* idp.bindJtiTarget({
          ...key,
          target: { userId, subjectFormat: subject.format },
        });
        if (target === null) {
          return yield* finishLogout(
            'okta',
            { replayed: true, sessionsRevoked: 0, tokensRevoked: 0 },
            new Response(null, { status: 204, headers: noStoreRecord() }),
          );
        }
      }

      // A failure here leaves the identifier pending, so the sender's retry repeats the
      // revocation.
      const outcome = yield* idp.applyOktaRevocation({
        issuer: config.issuer,
        jti: verified.jti,
        exp: verified.exp,
        userId: target.userId,
        subjectFormat: target.subjectFormat,
        revokeRegistryTokens: config.revokeRegistryTokens,
        now,
      });
      return yield* finishLogout(
        'okta',
        outcome,
        new Response(null, { status: 204, headers: noStoreRecord() }),
      );
    }).pipe(Effect.catchCause((cause) => serverError('okta', cause)));
  },
);

/**
 * Resolves the dashboard user named by a revocation request, or null.
 *
 * An email subject only matches through a linked Okta identity (whose email is refreshed on each
 * verified Okta sign in), never through the dashboard user email, so users who never signed in with
 * Okta cannot be targeted. An address shared by several users matches nobody.
 */
const resolveOktaUser = Effect.fnUntraced(function* (
  idp: IdpLogout['Service'],
  config: OktaLogoutConfig,
  subject: SubjectIdentifier,
) {
  if (subject.format === 'iss_sub') {
    return isOktaIssuer(subject.iss, config)
      ? yield* idp.findUserIdByOktaSubject(subject.sub)
      : null;
  }

  const userIds = yield* idp.findUserIdsByOktaEmail(subject.email);
  if (userIds.length > 1) {
    yield* Effect.logWarning('okta email matches several dashboard users').pipe(
      Effect.annotateLogs({ event: 'auth.logout.ambiguous_subject', provider: 'okta' }),
    );

    return null;
  }

  return userIds[0] ?? null;
});

/**
 * Resolves Okta Universal Logout settings, or null when the feature is off or Okta sign in is not
 * fully configured.
 */
function getOktaLogoutConfig(settings: WebSettings): OktaLogoutConfig | null {
  if (!settings.idpLogout.oktaUniversalLogoutEnabled) {
    return null;
  }

  const provider = Option.getOrNull(settings.okta);
  if (provider === null) {
    return null;
  }

  const issuer = Option.match(settings.idpLogout.oktaUniversalLogoutIssuer, {
    onNone: () => new URL(provider.issuer).origin,
    onSome: normalizeOktaIssuer,
  });
  if (issuer === null) {
    return null;
  }

  return {
    provider,
    issuer,
    endpointUrl: new URL(OKTA_GLOBAL_TOKEN_REVOCATION_PATH, settings.appPublicUrl).toString(),
    revokeRegistryTokens: settings.idpLogout.oktaRevokeRegistryTokens,
  };
}

/**
 * Discovers the signing keys of an issuer and runs a verification with them.
 *
 * The JWKS must be served over https; when an explicit issuer is passed, the metadata is discovered
 * for it and the JWKS must share its origin.
 */
const verifyWithJwks = Effect.fnUntraced(function* <T, E, R>(
  config: OidcProviderConfig,
  verify: (keys: KeyResolver) => Effect.Effect<T, E, R>,
  issuerOverride?: string,
) {
  const issuerConfig =
    issuerOverride === undefined ? config : { ...config, issuer: issuerOverride };
  const metadata = yield* (yield* OidcDiscovery).discover(issuerConfig, { rememberFailure: true });
  const jwksUri = metadata.jwks_uri === undefined ? null : new URL(metadata.jwks_uri);
  if (
    jwksUri === null ||
    jwksUri.protocol !== 'https:' ||
    (issuerOverride !== undefined && jwksUri.origin !== new URL(issuerOverride).origin)
  ) {
    return yield* Effect.die(new Error('jwks_uri_invalid'));
  }

  return yield* verify(yield* (yield* Jwks).resolver(jwksUri.toString()));
});

/**
 * Returns whether an `iss_sub` issuer names this Okta organization.
 */
function isOktaIssuer(iss: string, config: OktaLogoutConfig): boolean {
  const normalized = iss.replace(TRAILING_SLASHES_PATTERN, '');
  return normalized === config.issuer || normalized === config.provider.issuer;
}

import { extractBearerToken } from '@tarlane/credentials';
import { parsePackageName } from '@tarlane/npm';
import { IncomingRequest } from '@tarlane/workers';
import { Effect } from 'effect';

import type { InstallClientMetadata } from '../../oidc/install-exchange.ts';

import { noStoreCacheHeaders } from '../../http/cache.ts';
import { exchangeOidcTokenForPackageToken } from '../../oidc/exchange.ts';
import { exchangeOidcTokenForInstallToken } from '../../oidc/install-exchange.ts';

/**
 * Accepted shape of the unverified client metadata headers.
 */
const CLIENT_METADATA_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;

/**
 * Message for a missing or unusable OIDC bearer token. It is kept in one place so every route
 * answers with the same npm-compatible text.
 */
const UNAUTHORIZED_MESSAGE = 'OIDC token exchange error - unauthorized';

/**
 * Message for a package name in the exchange path that is not a valid npm name.
 */
const PACKAGE_NOT_FOUND_MESSAGE = 'OIDC token exchange error - package not found';

/**
 * Exchanges the bearer OIDC token for a package-scoped publish token, or answers with the
 * npm-compatible error.
 */
const handleOidcExchange = Effect.fn('handleOidcExchange')(function* (
  packageSegment: string | undefined,
) {
  const request = yield* IncomingRequest;
  const bearerToken = extractBearerToken(request.headers.get('Authorization'));
  if (bearerToken === null) {
    return oidcExchangeMessageResponse(401, UNAUTHORIZED_MESSAGE);
  }

  const packageName = packageSegment === undefined ? null : parsePackageName(packageSegment);
  if (packageName === null) {
    return oidcExchangeMessageResponse(404, PACKAGE_NOT_FOUND_MESSAGE);
  }

  return yield* exchangeOidcTokenForPackageToken({
    packageName: packageName.name,
    bearerToken,
  }).pipe(
    Effect.map((response) => oidcExchangeJsonResponse(response, 201)),
    Effect.catchTag('OidcExchangeError', (error) =>
      Effect.succeed(oidcExchangeMessageResponse(error.status, error.message)),
    ),
  );
});

/**
 * Exchanges the bearer OIDC token for a read-only install token. The client metadata headers are
 * optional.
 */
const handleOidcInstallExchange = Effect.fn('handleOidcInstallExchange')(function* () {
  const request = yield* IncomingRequest;
  const bearerToken = extractBearerToken(request.headers.get('Authorization'));
  if (bearerToken === null) {
    return oidcExchangeMessageResponse(401, UNAUTHORIZED_MESSAGE);
  }

  return yield* exchangeOidcTokenForInstallToken({
    bearerToken,
    clientMetadata: readClientMetadata(request.headers),
    registryUrl: new URL(request.url).origin,
  }).pipe(
    Effect.map((response) => oidcExchangeJsonResponse(response, 201)),
    Effect.catchTag('OidcExchangeError', (error) =>
      Effect.succeed(oidcExchangeMessageResponse(error.status, error.message)),
    ),
  );
});

/**
 * Reads the optional client metadata headers, dropping malformed values.
 */
function readClientMetadata(headers: Headers): InstallClientMetadata {
  return {
    deploymentId: clientMetadataValue(headers.get('X-Tarlane-Deployment-Id')),
    gitSha: clientMetadataValue(headers.get('X-Tarlane-Git-Sha')),
  };
}

/**
 * Returns a trimmed header value when it matches the accepted shape.
 */
function clientMetadataValue(value: string | null): string | null {
  const trimmed = value?.trim() ?? '';
  return CLIENT_METADATA_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * Builds a successful exchange response. Exchanged tokens are never cached.
 */
function oidcExchangeJsonResponse(body: unknown, status: 201): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: noStoreCacheHeaders(),
  });
}

/**
 * Builds an npm-compatible `{ message }` error response. Errors are never cached.
 */
function oidcExchangeMessageResponse(status: 400 | 401 | 404 | 500, message: string): Response {
  return new Response(JSON.stringify({ message }), {
    status,
    headers: noStoreCacheHeaders(),
  });
}

export { handleOidcExchange, handleOidcInstallExchange };

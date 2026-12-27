import { decodePackageSegment, parsePackageName } from '@tarlane/npm';
import { clientIpAddress, IncomingRequest, userAgent } from '@tarlane/workers';
import { Effect } from 'effect';

import type { ManagementActor } from '../../packages/management/index.ts';

import {
  canOwnPackage,
  canPerformPackageAction,
  forbiddenPackageAction,
  requireFreshToken,
  requireToken,
} from '../../auth/tokens.ts';
import { JSON_BODY_READ_TIMEOUT_MS, readJsonBody, withBodyReadTimeout } from '../../http/body.ts';
import { jsonResponse } from '../../http/responses.ts';
import {
  configureTrustedPublishers,
  listTrustedPublishers,
  revokeTrustedPublisher,
} from '../../packages/trust/index.ts';
import { RegistryConfig } from '../../runtime/config.ts';
import { RegistryError } from '../../runtime/errors.ts';

/**
 * Maximum request body size for `POST /-/package/:name/trust` (at most 10 small OIDC config
 * objects), preventing publish-sized gzip expansion on a buffered JSON route.
 */
const MAX_TRUST_BODY_BYTES = 64 * 1024;

/**
 * Handles `npm trust list`.
 */
const handleList = Effect.fn('Trust.handleList')(function* (escapedPackageName: string) {
  const { packageName } = yield* authorizeTrustManagement(escapedPackageName);
  return jsonResponse(yield* listTrustedPublishers(packageName));
});

/**
 * Handles `npm trust github|gitlab`.
 */
const handleConfigure = Effect.fn('Trust.handleConfigure')(function* (escapedPackageName: string) {
  yield* authorizeTrustCreation(escapedPackageName);
  const { maxJsonBodyBytes } = yield* RegistryConfig;
  const body = yield* withBodyReadTimeout(
    readJsonBody(Math.min(maxJsonBodyBytes, MAX_TRUST_BODY_BYTES), {
      error: 'trust_invalid',
      code: 'E_TRUST_INVALID',
    }),
    JSON_BODY_READ_TIMEOUT_MS,
  );
  // The caller may have lost access while the body was read, and again during the provider lookups.
  const authorizeAgain = requireFreshToken.pipe(
    Effect.andThen(authorizeTrustCreation(escapedPackageName)),
  );
  const { packageName } = yield* authorizeAgain;
  return jsonResponse(
    yield* configureTrustedPublishers(
      packageName,
      body,
      Effect.map(authorizeAgain, ({ actor }) => actor),
    ),
  );
});

/**
 * Requires a caller who may create trusted publishers. Creating one resolves the repository with
 * the operator's provider token, so it needs an administrator or a package owner.
 */
const authorizeTrustCreation = Effect.fnUntraced(function* (escapedPackageName: string) {
  const { packageName, scope, actor, token } = yield* authorizeTrustManagement(escapedPackageName);
  if (!(yield* canOwnPackage(token, packageName, scope))) {
    return yield* RegistryError.forbidden(
      'only package owners or administrators can create trusted publishers',
    );
  }

  return { packageName, actor };
});

/**
 * Handles `npm trust revoke`.
 */
const handleRevoke = Effect.fn('Trust.handleRevoke')(function* (
  escapedPackageName: string,
  configIdSegment: string,
) {
  const { packageName, scope, actor, token } = yield* authorizeTrustManagement(escapedPackageName);
  // Revoking mirrors creating: owners and administrators only.
  if (!(yield* canOwnPackage(token, packageName, scope))) {
    return yield* RegistryError.forbidden(
      'only package owners or administrators can revoke trusted publishers',
    );
  }

  yield* revokeTrustedPublisher(packageName, decodePackageSegment(configIdSegment) ?? '', actor);
  return new Response(null, { status: 204 });
});

/**
 * Requires a long-lived token that can publish the package.
 */
const authorizeTrustManagement = Effect.fnUntraced(function* (escapedPackageName: string) {
  const request = yield* IncomingRequest;
  const token = yield* requireToken;
  const packageName = parsePackageName(escapedPackageName);
  if (packageName === null) {
    return yield* RegistryError.notFound('package not found');
  }

  if (token.kind === 'oidc_session') {
    return yield* RegistryError.forbidden(
      'trusted publishing sessions cannot manage trusted publishers',
    );
  }

  if (!(yield* canPerformPackageAction(token, packageName.name, packageName.scope, 'manage'))) {
    return yield* forbiddenPackageAction(
      token,
      packageName.name,
      packageName.scope,
      'token cannot manage trusted publishers for this package',
    );
  }

  const actor: ManagementActor = {
    tokenId: token.id,
    label: token.name,
    ipAddress: clientIpAddress(request),
    userAgent: userAgent(request),
  };
  return { packageName: packageName.name, scope: packageName.scope, actor, token };
});

export {
  handleConfigure as handleConfigureTrust,
  handleList as handleListTrust,
  handleRevoke as handleRevokeTrust,
};

import type { auditLogs, Insert } from '@tarlane/db';
import type { PackageName } from '@tarlane/npm';

import { generatePrefixedId } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import { parsePackageName } from '@tarlane/npm';
import { clientIpAddress, IncomingRequest, userAgent } from '@tarlane/workers';
import { Effect, Schema } from 'effect';

import type { AuthToken, PackageAction } from '../../auth/tokens.ts';
import type { ManagementActor } from '../../packages/management/index.ts';

import {
  canPerformPackageAction,
  canPublishPackage,
  forbiddenPackageAction,
  ownerGrantAllows,
  publishPolicyAllows,
  requireFreshToken,
  requireToken,
} from '../../auth/tokens.ts';
import { readJsonBody } from '../../http/body.ts';
import { PUBLISH_POLICY_BLOCKED } from '../../packages/publish/index.ts';
import { RegistryConfig } from '../../runtime/config.ts';
import { RegistryError } from '../../runtime/errors.ts';
import { unixSeconds } from '../../runtime/time.ts';
import { PACKAGE_NOT_FOUND } from './index.ts';

/**
 * Why a denied publish was refused. The value is written to the logs and audit trail.
 */
type PublishDenialReason =
  | 'publish_not_allowed'
  | 'missing_publish_grant'
  | 'trusted_publisher_action_not_allowed'
  | 'publish_policy_requires_trusted_publishing'
  | 'missing_publish_scope';

/**
 * Request-scoped audit row written by package write and publish routes.
 */
type RouteAuditInput = Omit<
  Insert<typeof auditLogs>,
  'id' | 'artifactKind' | 'ipAddress' | 'userAgent' | 'payloadJson' | 'createdAt'
> & {
  /**
   * JSON payload stored with the event.
   */
  payload: Schema.JsonObject;

  /**
   * Extra fields logged when the best-effort write fails.
   */
  logFields: Record<string, string | number | boolean | null>;
};

/**
 * Builds audit attribution for token-authorized package management.
 */
function managementActor(token: AuthToken, request: Request): ManagementActor {
  return {
    tokenId: token.id,
    label: token.name,
    ipAddress: clientIpAddress(request),
    userAgent: userAgent(request),
  };
}

/**
 * Reads the request JSON body within the tighter of the configured limit and `maxBytes`, mapping
 * malformed JSON onto the publish validation error family.
 */
const readPublishJsonBody = Effect.fnUntraced(function* (maxBytes: number) {
  const { maxJsonBodyBytes } = yield* RegistryConfig;
  return yield* readJsonBody(Math.min(maxJsonBodyBytes, maxBytes), {
    error: 'publish_invalid',
    code: 'E_PUBLISH_INVALID',
  });
});

/**
 * Authorizes an already-authenticated token for a package write action.
 */
const authorizePackageWriteToken = Effect.fnUntraced(function* (
  token: AuthToken,
  escapedPackageName: string,
  action: PackageAction,
) {
  const packageName = parsePackageName(escapedPackageName);
  if (packageName === null) {
    return yield* RegistryError.notFound(PACKAGE_NOT_FOUND);
  }

  const allowed = yield* canPerformPackageAction(
    token,
    packageName.name,
    packageName.scope,
    action,
  );
  if (!allowed) {
    return yield* denyPackageWrite(token, packageName, action);
  }

  return { token, packageName };
});

/**
 * Authorizes the caller for npm package route handlers. The helper keeps token checks centralized
 * before route handlers touch D1 or R2.
 */
const authorizePackageWrite = Effect.fnUntraced(function* (
  escapedPackageName: string,
  action: PackageAction,
) {
  const token = yield* requireToken;
  return yield* authorizePackageWriteToken(token, escapedPackageName, action);
});

/**
 * Re-authenticates the caller against D1 and re-authorizes the package write action after reading a
 * streaming request body, so token revocation, expiry, role demotion, and grant removal take effect
 * before any mutation commits.
 */
const authorizeFreshPackageWrite = Effect.fnUntraced(function* (
  escapedPackageName: string,
  action: PackageAction,
) {
  const token = yield* requireFreshToken;
  return yield* authorizePackageWriteToken(token, escapedPackageName, action);
});

/**
 * Logs and audits a denied write, then fails with the reason the caller can act on.
 */
const denyPackageWrite = Effect.fnUntraced(function* (
  token: AuthToken,
  packageName: PackageName,
  action: PackageAction,
) {
  const blockedByPolicy =
    action === 'publish' &&
    token.kind !== 'oidc_session' &&
    (yield* canPublishPackage(token, packageName.name, packageName.scope)) &&
    !(yield* publishPolicyAllows(token, packageName.name));
  const missingGrant = !(yield* ownerGrantAllows(token, packageName.name, packageName.scope));
  const reason = publishDenialReason(token, { blockedByPolicy, missingGrant });
  const tokenFields = {
    tokenCanPublish: token.canPublish === 1,
    tokenKind: token.kind,
    tokenReadonly: token.readonly === 1,
  };
  yield* Effect.logWarning('registry publish denied').pipe(
    Effect.annotateLogs({
      event: 'registry.publish.denied',
      packageName: packageName.name,
      reason,
      action,
      tokenId: token.id,
      tokenName: token.name,
      ...tokenFields,
    }),
  );
  yield* writeAuditLog({
    eventType: 'npm.package.publish.denied',
    actorType: 'token',
    actorTokenId: token.id,
    actorLabel: token.name,
    targetType: 'artifact',
    targetId: packageName.name,
    artifactName: packageName.name,
    artifactReference: null,
    payload: { reason, action, ...tokenFields },
    logFields: { packageName: packageName.name, tokenId: token.id },
  });

  return yield* forbiddenPackageAction(
    token,
    packageName.name,
    packageName.scope,
    deniedActionMessage(action, blockedByPolicy),
  );
});

/**
 * Names the first requirement a denied write failed, in the order the caller can act on them.
 */
function publishDenialReason(
  token: AuthToken,
  denial: { readonly blockedByPolicy: boolean; readonly missingGrant: boolean },
): PublishDenialReason {
  if (token.canPublish !== 1) {
    return 'publish_not_allowed';
  }

  if (denial.missingGrant) {
    return 'missing_publish_grant';
  }

  if (token.kind === 'oidc_session') {
    return 'trusted_publisher_action_not_allowed';
  }

  if (denial.blockedByPolicy) {
    return 'publish_policy_requires_trusted_publishing';
  }

  return 'missing_publish_scope';
}

/**
 * The 403 message for a denied action. A package that only accepts trusted publishing says so,
 * because the caller's token is otherwise valid.
 */
function deniedActionMessage(action: PackageAction, blockedByPolicy: boolean): string {
  if (blockedByPolicy) {
    return PUBLISH_POLICY_BLOCKED;
  }

  if (action === 'publish') {
    return 'token cannot publish package';
  }

  return 'token cannot perform this action on the package';
}

/**
 * Writes a best-effort npm package audit row with request IP and user agent.
 *
 * Audit failures are logged but never fail the client request, matching the registry's read and
 * denial paths.
 */
const writeAuditLog = Effect.fnUntraced(function* ({
  payload,
  logFields,
  ...row
}: RouteAuditInput) {
  const request = yield* IncomingRequest;
  const database = yield* Database;
  const createdAt = yield* unixSeconds;
  const payloadJson = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
    payload,
  ).pipe(Effect.orDie);
  yield* database
    .query(
      'auditLogs.insertRouteEvent',
      (db) =>
        db`INSERT INTO "audit_logs" ${db.insert({
          ...row,
          id: generatePrefixedId('evt'),
          artifactKind: 'npm_package',
          ipAddress: clientIpAddress(request),
          userAgent: userAgent(request),
          payloadJson,
          createdAt,
        })}`,
    )
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning('registry audit log write failed', cause).pipe(
          Effect.annotateLogs({
            event: 'registry.audit.write_failed',
            auditEventType: row.eventType,
            ...logFields,
          }),
        ),
      ),
    );
});

export {
  authorizeFreshPackageWrite,
  authorizePackageWrite,
  denyPackageWrite,
  managementActor,
  readPublishJsonBody,
};

import type { Hashing } from '@tarlane/crypto';
import type { auditLogs, Insert } from '@tarlane/db';
import type { DatabaseError } from '@tarlane/db/d1';
import type {
  WorkloadIdentityKey,
  WorkloadProviderAdapter,
  WorkloadProviderId,
} from '@tarlane/trusted-publishing';

import { maskTokenSecret, tokenPrefixForSecret } from '@tarlane/credentials';
import { generateTokenSecret, hashTokenSecret } from '@tarlane/credentials/effect';
import { generatePrefixedId, packages } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { detectWorkloadProviderByIssuer } from '@tarlane/trusted-publishing';
import { Cause, Effect, Option, Result, Schema } from 'effect';

import type { VerifiedOidcJwt } from './jwt.ts';
import type { PublishAction } from './publish-grants.ts';
import type { OidcExchangeInput } from './shared.ts';
import type { MatchedWorkload } from './workloads.ts';

import { RegistryConfig } from '../runtime/config.ts';
import { unixSeconds } from '../runtime/time.ts';
import { verifyOidcJwt } from './jwt.ts';
import { loadPublishGrants, unionActions } from './publish-grants.ts';
import { persistOidcRejection } from './rejections.ts';
import { consumeOidcReplayNonce } from './replay.ts';
import {
  cleanupInsertedToken,
  internalError,
  logUnverifiedExchangeFailure,
  OidcExchangeError,
  readUnverifiedOidcClaims,
  replayIdentifiers,
  unauthorized,
  unixSecondsToIso,
  verifyOptionsFor,
} from './shared.ts';
import { hashOidcSubject } from './subjects.ts';
import {
  findMatchingWorkloads,
  persistOidcSession,
  requireConfiguredUnpinnedIssuer,
  WorkloadAuthorizationChanged,
} from './workloads.ts';

export { OidcExchangeError } from './shared.ts';

/**
 * Lifetime for package-scoped tokens minted from the publish exchange.
 */
const OIDC_SESSION_SECONDS = 60 * 60;

/**
 * Runtime guard for {@link WorkloadAuthorizationChanged} errors.
 */
const isWorkloadAuthorizationChanged = Schema.is(WorkloadAuthorizationChanged);

/**
 * Runtime guard for {@link OidcExchangeError} errors.
 */
const isOidcExchangeError = Schema.is(OidcExchangeError);

/**
 * Encodes structured JSON audit payloads without using global `JSON.stringify`.
 */
const encodeAuditPayload = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * Internal reason codes persisted in safe OIDC exchange audit events.
 *
 * Route responses intentionally stay npm-compatible and do not expose these detailed reasons to
 * clients. Only tokens with a verified signature are audited; tokens that fail verification are
 * logged without an audit row.
 */
type OidcExchangeFailureReason =
  | 'unknown_issuer'
  | 'missing_jti'
  | 'replay_detected'
  | 'provider_cannot_publish'
  | 'no_matching_workload'
  | 'no_publish_grant'
  | 'authorization_changed'
  | 'internal_error';

/**
 * Successful npm OIDC exchange response body.
 */
type ExchangeOidcTokenResponse = {
  /**
   * Token type advertised to npm clients.
   */
  token_type: 'oidc';

  /**
   * Raw short-lived package-scoped npm token.
   */
  token: string;

  /**
   * ISO timestamp when the token was created.
   */
  created: string;

  /**
   * ISO timestamp when the token expires.
   */
  expires: string;
};

/**
 * Safe audit context of one publish exchange attempt.
 */
type OidcExchangeAuditEvent = {
  /**
   * Whether the exchange succeeded.
   */
  eventType: 'oidc.exchange.success' | 'oidc.exchange.failure';

  /**
   * Requested package.
   */
  packageName: string;

  /**
   * Provider inferred from the issuer, or null when unknown.
   */
  provider: WorkloadProviderId | null;

  /**
   * Token issuer, or null when it could not be read.
   */
  issuer: string | null;

  /**
   * Raw subject; only its hash is stored.
   */
  subject: string | null;

  /**
   * Stable provider identity used to group rejection samples.
   */
  identity: WorkloadIdentityKey | null;

  /**
   * Workloads that matched the token.
   */
  workloadIds?: ReadonlyArray<string>;

  /**
   * Publish grants that authorized the exchange.
   */
  grantIds?: ReadonlyArray<string>;

  /**
   * Package write actions granted to the session.
   */
  actions?: ReadonlyArray<PublishAction>;

  /**
   * Failure reason; absent on success.
   */
  reason?: OidcExchangeFailureReason;

  /**
   * Whether the token carried a `jti`.
   */
  hasJti: boolean;

  /**
   * Unix timestamp of the attempt.
   */
  now: number;
};

/**
 * Exchanges a verified OIDC token for a package-scoped publish token.
 *
 * The token must match at least one enabled workload holding a publish grant on the package,
 * directly or through the package's active organization. The session receives the union of those
 * grants' npm actions (publish, stage, dist-tag) and lives one hour. Vercel workloads never
 * publish.
 */
export const exchangeOidcTokenForPackageToken = Effect.fn('exchangeOidcTokenForPackageToken')(
  function* (input: OidcExchangeInput & { packageName: string }) {
    const database = yield* Database;
    const now = input.nowSeconds ?? (yield* unixSeconds);
    const { oidcAudience: expectedAudience } = yield* RegistryConfig;
    if (expectedAudience === '') {
      return yield* internalError;
    }

    yield* requireConfiguredUnpinnedIssuer('publish', input.bearerToken);

    // Verify before looking up the package and answer an unknown package with
    // the same 401 as a bad token, so unauthenticated callers cannot probe
    // which private package names exist.
    const verification = yield* verifyOidcJwt(
      input.bearerToken,
      verifyOptionsFor(input, expectedAudience),
    ).pipe(Effect.result);
    const packageRow = yield* database.query('packages.find', (db) =>
      Sql.first(
        { name: packages.fields.name, scope: packages.fields.scope },
        db`SELECT "npm_packages"."name", "npm_packages"."scope"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${input.packageName} LIMIT ${1}`,
      ),
    );
    if (packageRow === undefined) {
      return yield* unauthorized;
    }

    if (Result.isFailure(verification)) {
      // The package exists, but anyone can name it: tokens that fail
      // verification are logged, never audited.
      yield* logUnverifiedExchangeFailure(
        'publish',
        verification.failure.reason,
        readUnverifiedOidcClaims(input.bearerToken),
      );
      return yield* unauthorized;
    }

    const verified = verification.success;
    const adapter = detectWorkloadProviderByIssuer(verified.issuer);
    const base = {
      eventType: 'oidc.exchange.failure' as const,
      packageName: packageRow.name,
      issuer: verified.issuer,
      subject: verified.subject,
      identity: adapter?.identityKeyFromToken(verified) ?? null,
      hasJti: verified.jwtId !== null,
      now,
    };

    if (adapter === null) {
      return yield* rejectExchange({ ...base, provider: null, reason: 'unknown_issuer' });
    }

    if (!adapter.supportsPublish) {
      return yield* rejectExchange({
        ...base,
        provider: adapter.id,
        reason: 'provider_cannot_publish',
      });
    }

    if (adapter.requiresJwtId && verified.jwtId === null) {
      return yield* rejectExchange({ ...base, provider: adapter.id, reason: 'missing_jti' });
    }

    const matched = yield* findMatchingWorkloads({ adapter, verified, audience: expectedAudience });
    if (matched.length === 0) {
      return yield* rejectExchange({
        ...base,
        provider: adapter.id,
        reason: 'no_matching_workload',
      });
    }

    const matchedIds = matched.map((workload) => workload.id);
    const grants = yield* loadPublishGrants(matchedIds, packageRow.name, packageRow.scope);
    if (grants.length === 0) {
      return yield* rejectExchange({
        ...base,
        provider: adapter.id,
        workloadIds: matchedIds,
        reason: 'no_publish_grant',
      });
    }

    const actions = unionActions(grants);
    const workloadIds = [...new Set(grants.map((grant) => grant.workloadId))];
    const contributing = matched.filter((workload) => workloadIds.includes(workload.id));
    const grantIds = grants.map((grant) => grant.id);
    const authorized = { ...base, provider: adapter.id, workloadIds, grantIds, actions };

    // Providers without `jti` (CircleCI) still get replay protection through
    // a nonce derived from the token's signed header and payload.
    yield* consumeOidcReplayNonce({
      provider: adapter.id,
      issuer: verified.issuer,
      subject: verified.subject,
      ...(yield* replayIdentifiers(verified, input.bearerToken, `package:${packageRow.name}`)),
      expiresAt: verified.expiresAt,
      nowSeconds: now,
    }).pipe(
      Effect.catchTag('OidcReplayRejected', () =>
        rejectExchange({ ...authorized, reason: 'replay_detected' }),
      ),
    );

    return yield* mintAndPersistPublishSession({
      packageName: packageRow.name,
      adapter,
      verified,
      actions,
      contributing,
      authorized,
      now,
    });
  },
  // Storage failures and defects surface as npm's generic internal exchange error.
  Effect.catchCause((cause) => {
    const failure = Cause.findErrorOption(cause);
    if (Option.isSome(failure) && isOidcExchangeError(failure.value)) {
      return Effect.fail(failure.value);
    }

    return Effect.logError('oidc exchange failed', cause).pipe(
      Effect.annotateLogs({ event: 'npm.oidc.exchange.failed' }),
      Effect.andThen(internalError),
    );
  }),
);

/**
 * Mints and persists a short-lived package-scoped publish token after authorization checks pass.
 */
const mintAndPersistPublishSession = Effect.fnUntraced(function* (params: {
  packageName: string;
  adapter: WorkloadProviderAdapter;
  verified: VerifiedOidcJwt;
  actions: ReadonlyArray<PublishAction>;
  contributing: ReadonlyArray<MatchedWorkload>;
  authorized: OidcExchangeAuditEvent;
  now: number;
}) {
  const { packageName, adapter, verified, actions, contributing, authorized, now } = params;
  const expiresAt = now + OIDC_SESSION_SECONDS;
  const rawToken = yield* generateTokenSecret('npm');
  const tokenId = generatePrefixedId('tok');
  const sessionMetadata = adapter.sessionMetadata(verified);
  const tokenHash = yield* hashTokenSecret(rawToken);
  const providerSubjectHash = yield* hashOidcSubject(verified.subject);
  yield* persistOidcSession({
    token: {
      id: tokenId,
      name: `OIDC trusted publishing session for ${packageName}`,
      description: `Short-lived OIDC trusted publishing session for ${packageName}`,
      tokenPrefix: tokenPrefixForSecret(rawToken),
      tokenHash,
      tokenMask: maskTokenSecret(rawToken),
      kind: 'oidc_session',
      readonly: 0,
      canRead: 1,
      canPublish: 1,
      bypass2fa: 0,
      cidrWhitelistJson: '[]',
      expiresAt,
      createdAt: now,
      updatedAt: now,
    },
    scopes: (['read', ...actions] as const).map((action) => ({
      entity: 'package' as const,
      action,
      target: packageName,
    })),
    session: {
      tokenId,
      kind: 'publish',
      provider: adapter.id,
      providerSubjectHash,
      repository: sessionMetadata.repository,
      ref: sessionMetadata.ref,
      sha: sessionMetadata.sha,
      runId: sessionMetadata.runId,
      runAttempt: sessionMetadata.runAttempt,
      workflowRef: sessionMetadata.workflowRef,
      environment: sessionMetadata.environment,
      clientMetadataJson: '{}',
      expiresAt,
      createdAt: now,
    },
    workloads: contributing,
    audit: yield* oidcExchangeAuditRow({ ...authorized, eventType: 'oidc.exchange.success' }),
    now,
    requiredPackageName: packageName,
  }).pipe(
    Effect.catchCause((cause) => {
      const changed = Cause.findErrorOption(cause);
      if (Option.isSome(changed) && isWorkloadAuthorizationChanged(changed.value)) {
        // A contributing workload lost authority mid-exchange: nothing was written.
        return rejectExchange({ ...authorized, reason: 'authorization_changed' });
      }

      return Effect.logError('oidc session persistence failed', cause).pipe(
        Effect.annotateLogs({
          event: 'npm.oidc.exchange.persist_failed',
          packageName,
        }),
        Effect.andThen(cleanupInsertedToken(tokenId)),
        Effect.andThen(writeOidcExchangeEvent({ ...authorized, reason: 'internal_error' })),
        Effect.andThen(internalError),
      );
    }),
  );

  return {
    token_type: 'oidc',
    token: rawToken,
    created: unixSecondsToIso(now),
    expires: unixSecondsToIso(expiresAt),
  } satisfies ExchangeOidcTokenResponse;
});

/**
 * Writes a failure audit event and rejects the exchange as unauthorized.
 */
function rejectExchange(
  event: OidcExchangeAuditEvent,
): Effect.Effect<never, OidcExchangeError | DatabaseError, Database | Hashing> {
  return writeOidcExchangeEvent(event).pipe(Effect.andThen(unauthorized));
}

/**
 * Writes a safe registry event for a publish exchange attempt.
 */
function writeOidcExchangeEvent(
  event: OidcExchangeAuditEvent,
): Effect.Effect<void, DatabaseError, Database | Hashing> {
  return Effect.gen(function* () {
    const row = yield* oidcExchangeAuditRow(event);
    yield* persistOidcRejection(row, event);
  });
}

/**
 * Builds a safe audit row for a publish exchange attempt.
 *
 * Raw JWTs, bearer tokens, provider subjects, and `jti` values are excluded; the subject is stored
 * only as a deterministic registry hash.
 */
const oidcExchangeAuditRow = Effect.fnUntraced(function* (event: OidcExchangeAuditEvent) {
  const subjectHash = event.subject === null ? null : yield* hashOidcSubject(event.subject);
  return {
    id: generatePrefixedId('evt'),
    eventType:
      event.eventType === 'oidc.exchange.success'
        ? 'npm.oidc.exchange.success'
        : 'npm.oidc.exchange.failure',
    actorType: 'oidc' as const,
    actorTokenId: null,
    actorLabel: subjectHash,
    targetType: 'artifact',
    targetId: event.packageName,
    artifactKind: 'npm_package',
    artifactName: event.packageName,
    artifactReference: null,
    ipAddress: null,
    userAgent: null,
    payloadJson: encodeAuditPayload({
      provider: event.provider,
      issuer: event.issuer,
      subjectHash,
      workloadIds: event.workloadIds ?? [],
      grantIds: event.grantIds ?? [],
      actions: event.actions ?? [],
      reason: event.reason,
      hasJti: event.hasJti,
    }),
    createdAt: event.now,
  } satisfies Insert<typeof auditLogs>;
});

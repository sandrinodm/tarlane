import type { Hashing } from '@tarlane/crypto';
import type { auditLogs, Insert } from '@tarlane/db';
import type { Database, DatabaseError } from '@tarlane/db/d1';
import type {
  WorkloadIdentityKey,
  WorkloadProviderAdapter,
  WorkloadProviderId,
} from '@tarlane/trusted-publishing';

import { maskTokenSecret, tokenPrefixForSecret } from '@tarlane/credentials';
import { generateTokenSecret, hashTokenSecret } from '@tarlane/credentials/effect';
import { generatePrefixedId } from '@tarlane/db';
import {
  detectWorkloadProviderByIssuer,
  hasVercelDefaultAudience,
} from '@tarlane/trusted-publishing';
import { Cause, Effect, Option, Result, Schema } from 'effect';

import type { InstallClientMetadata } from './install-helpers.ts';
import type { VerifiedOidcJwt } from './jwt.ts';
import type { OidcExchangeInput } from './shared.ts';
import type { MatchedWorkload, OidcSessionScope } from './workloads.ts';

import { RegistryConfig } from '../runtime/config.ts';
import { unixSeconds } from '../runtime/time.ts';
import {
  clientMetadataRecord,
  installTokenName,
  loadInstallScopes,
  registryUrlWithSlash,
  shortestTtl,
} from './install-helpers.ts';
import { verifyOidcJwt } from './jwt.ts';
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

export type { InstallClientMetadata } from './install-helpers.ts';

/**
 * Most scope rows one install token may carry.
 */
export const MAX_INSTALL_SCOPE_ROWS = 500;

/**
 * Install tokens that would expire sooner than this are refused: the OIDC token is about to expire
 * and an install could not finish.
 */
const MIN_INSTALL_TOKEN_SECONDS = 60;

/**
 * Replay namespace of the install exchange, separate from every package.
 */
const INSTALL_REPLAY_NAMESPACE = 'install';

/**
 * Runtime guard for {@link WorkloadAuthorizationChanged} errors.
 */
const isWorkloadAuthorizationChanged = Schema.is(WorkloadAuthorizationChanged);

/**
 * Runtime guard for {@link OidcExchangeError} errors.
 */
const isOidcExchangeError = Schema.is(OidcExchangeError);

/**
 * Encodes structured JSON payloads without using global `JSON.stringify`.
 */
const encodeJsonPayload = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * Internal reason codes persisted in install exchange audit events. Clients always get the same
 * generic 401. Only tokens with a verified signature are audited; invalid tokens are logged without
 * an audit row.
 */
type InstallExchangeFailureReason =
  | 'unknown_issuer'
  | 'missing_jti'
  | 'vercel_default_audience'
  | 'replay_detected'
  | 'no_matching_workload'
  | 'no_grants'
  | 'too_many_grants'
  | 'token_expiring'
  | 'authorization_changed'
  | 'internal_error';

/**
 * Successful install exchange response body.
 */
type ExchangeOidcInstallTokenResponse = {
  /**
   * Token type: a read-only install session.
   */
  token_type: 'oidc_install';

  /**
   * Raw short-lived read-only npm token.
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

  /**
   * Registry URL the token is valid for, with a trailing slash.
   */
  registry: string;
};

/**
 * Safe audit context of one install exchange attempt.
 */
type InstallExchangeAuditEvent = {
  /**
   * Whether the exchange succeeded.
   */
  success: boolean;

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
   * Package scope rows granted.
   */
  packageCount?: number;

  /**
   * Organization scope rows granted.
   */
  scopeCount?: number;

  /**
   * Deployment or CI environment from the verified token.
   */
  environment?: string | null;

  /**
   * Failure reason; absent on success.
   */
  reason?: InstallExchangeFailureReason;

  /**
   * Whether the token carried a `jti`.
   */
  hasJti: boolean;

  /**
   * Unverified client-reported context.
   */
  clientMetadata: InstallClientMetadata;

  /**
   * Unix timestamp of the attempt.
   */
  now: number;
};

/**
 * Exchanges a verified OIDC token for a short-lived read-only install token.
 *
 * Every enabled workload matching the token contributes all its grants, read or publish: package
 * grants become `package` read scopes and grants on active organizations become `scope` read
 * scopes. The token cannot publish, stage, change dist-tags, or manage anything, and expires after
 * the shortest read lifetime of the matched workloads, never after the OIDC token itself.
 */
export const exchangeOidcTokenForInstallToken = Effect.fn('exchangeOidcTokenForInstallToken')(
  function* (
    input: OidcExchangeInput & { clientMetadata?: InstallClientMetadata; registryUrl?: string },
  ) {
    const now = input.nowSeconds ?? (yield* unixSeconds);
    const clientMetadata = input.clientMetadata ?? { deploymentId: null, gitSha: null };
    const { oidcAudience: expectedAudience, publicUrl } = yield* RegistryConfig;
    if (expectedAudience === '') {
      return yield* internalError;
    }

    yield* requireConfiguredUnpinnedIssuer('install', input.bearerToken);

    const verification = yield* verifyOidcJwt(
      input.bearerToken,
      verifyOptionsFor(input, expectedAudience),
    ).pipe(Effect.result);
    if (Result.isFailure(verification)) {
      // Unauthenticated callers can send unlimited garbage, so tokens that
      // fail verification are logged but never written to the audit log.
      yield* logUnverifiedExchangeFailure(
        'install',
        verification.failure.reason,
        readUnverifiedOidcClaims(input.bearerToken),
      );
      return yield* unauthorized;
    }

    const verified = verification.success;
    const adapter = detectWorkloadProviderByIssuer(verified.issuer);
    const base = {
      success: false,
      issuer: verified.issuer,
      subject: verified.subject,
      identity: adapter?.identityKeyFromToken(verified) ?? null,
      hasJti: verified.jwtId !== null,
      clientMetadata,
      now,
    };

    if (adapter === null) {
      return yield* rejectInstallExchange({ ...base, provider: null, reason: 'unknown_issuer' });
    }

    const sessionMetadata = adapter.sessionMetadata(verified);
    const context = { ...base, provider: adapter.id, environment: sessionMetadata.environment };
    const authorized = yield* authorizeInstallWorkloads({
      context,
      verified,
      adapter,
      expectedAudience,
      bearerToken: input.bearerToken,
      now,
    });
    return yield* mintAndPersistInstallSession({
      adapter,
      verified,
      sessionMetadata,
      clientMetadata,
      matched: authorized.matched,
      scopes: authorized.scopes,
      counted: authorized.counted,
      expiresAt: authorized.expiresAt,
      now,
      registryUrl: publicUrl === '' ? (input.registryUrl ?? '') : publicUrl,
    });
  },
  // Storage failures and defects surface as the generic internal exchange error.
  Effect.catchCause((cause) => {
    const failure = Cause.findErrorOption(cause);
    if (Option.isSome(failure) && isOidcExchangeError(failure.value)) {
      return Effect.fail(failure.value);
    }

    return Effect.logError('oidc install exchange failed', cause).pipe(
      Effect.annotateLogs({ event: 'npm.oidc.install_exchange.failed' }),
      Effect.andThen(internalError),
    );
  }),
);

/**
 * Validates provider install prerequisites, matches workloads, loads scopes, and consumes the
 * replay nonce.
 */
const authorizeInstallWorkloads = Effect.fnUntraced(function* (params: {
  context: InstallExchangeAuditEvent;
  verified: VerifiedOidcJwt;
  adapter: WorkloadProviderAdapter;
  expectedAudience: string;
  bearerToken: string;
  now: number;
}) {
  const { context, verified, adapter, expectedAudience, bearerToken, now } = params;
  if (adapter.requiresJwtId && verified.jwtId === null) {
    return yield* rejectInstallExchange({ ...context, reason: 'missing_jti' });
  }

  // Vercel's default audience is shared with every backend a project talks
  // to, so a token carrying it next to the Tarlane audience is refused.
  if (adapter.id === 'vercel' && hasVercelDefaultAudience(verified.audience)) {
    return yield* rejectInstallExchange({ ...context, reason: 'vercel_default_audience' });
  }

  const matched = yield* findMatchingWorkloads({ adapter, verified, audience: expectedAudience });
  if (matched.length === 0) {
    return yield* rejectInstallExchange({ ...context, reason: 'no_matching_workload' });
  }

  const workloadIds = matched.map((workload) => workload.id);
  const scopes = yield* loadInstallScopes(workloadIds);
  const counted: InstallExchangeAuditEvent = {
    ...context,
    workloadIds,
    packageCount: scopes.filter((scope) => scope.entity === 'package').length,
    scopeCount: scopes.filter((scope) => scope.entity === 'scope').length,
  };
  if (scopes.length === 0) {
    return yield* rejectInstallExchange({ ...counted, reason: 'no_grants' });
  }

  if (scopes.length > MAX_INSTALL_SCOPE_ROWS) {
    return yield* rejectInstallExchange({ ...counted, reason: 'too_many_grants' });
  }

  const expiresAt = Math.min(now + shortestTtl(matched), verified.expiresAt);
  if (expiresAt < now + MIN_INSTALL_TOKEN_SECONDS) {
    return yield* rejectInstallExchange({ ...counted, reason: 'token_expiring' });
  }

  yield* consumeOidcReplayNonce({
    provider: adapter.id,
    issuer: verified.issuer,
    subject: verified.subject,
    ...(yield* replayIdentifiers(verified, bearerToken, INSTALL_REPLAY_NAMESPACE)),
    expiresAt: verified.expiresAt,
    nowSeconds: now,
  }).pipe(
    Effect.catchTag('OidcReplayRejected', () =>
      rejectInstallExchange({ ...counted, reason: 'replay_detected' }),
    ),
  );
  return { matched, scopes, counted, expiresAt };
});

/**
 * Mints and persists a short-lived read-only install token after authorization checks pass.
 */
const mintAndPersistInstallSession = Effect.fnUntraced(function* (params: {
  adapter: WorkloadProviderAdapter;
  verified: VerifiedOidcJwt;
  sessionMetadata: ReturnType<WorkloadProviderAdapter['sessionMetadata']>;
  clientMetadata: InstallClientMetadata;
  matched: ReadonlyArray<MatchedWorkload>;
  scopes: ReadonlyArray<OidcSessionScope>;
  counted: InstallExchangeAuditEvent;
  expiresAt: number;
  now: number;
  registryUrl: string;
}) {
  const {
    adapter,
    verified,
    sessionMetadata,
    clientMetadata,
    matched,
    scopes,
    counted,
    expiresAt,
    now,
    registryUrl,
  } = params;
  const rawToken = yield* generateTokenSecret('npm');
  const tokenId = generatePrefixedId('tok');
  const tokenHash = yield* hashTokenSecret(rawToken);
  const providerSubjectHash = yield* hashOidcSubject(verified.subject);
  yield* persistOidcSession({
    token: {
      id: tokenId,
      name: installTokenName(matched),
      description: 'Short-lived read-only OIDC install session',
      tokenPrefix: tokenPrefixForSecret(rawToken),
      tokenHash,
      tokenMask: maskTokenSecret(rawToken),
      kind: 'oidc_session',
      readonly: 1,
      canRead: 1,
      canPublish: 0,
      bypass2fa: 0,
      cidrWhitelistJson: '[]',
      expiresAt,
      createdAt: now,
      updatedAt: now,
    },
    scopes,
    session: {
      tokenId,
      kind: 'install',
      provider: adapter.id,
      providerSubjectHash,
      repository: sessionMetadata.repository,
      ref: sessionMetadata.ref,
      sha: sessionMetadata.sha,
      runId: sessionMetadata.runId,
      runAttempt: sessionMetadata.runAttempt,
      workflowRef: sessionMetadata.workflowRef,
      environment: sessionMetadata.environment,
      clientMetadataJson: encodeJsonPayload(clientMetadataRecord(clientMetadata)),
      expiresAt,
      createdAt: now,
    },
    workloads: matched,
    audit: yield* installExchangeAuditRow({ ...counted, success: true }),
    now,
  }).pipe(
    Effect.catchCause((cause) => {
      const changed = Cause.findErrorOption(cause);
      if (Option.isSome(changed) && isWorkloadAuthorizationChanged(changed.value)) {
        // A matched workload lost authority mid-exchange: nothing was written.
        return rejectInstallExchange({ ...counted, reason: 'authorization_changed' });
      }

      return Effect.logError('oidc install session persistence failed', cause).pipe(
        Effect.annotateLogs({ event: 'npm.oidc.install_exchange.persist_failed' }),
        Effect.andThen(cleanupInsertedToken(tokenId)),
        Effect.andThen(writeInstallExchangeEvent({ ...counted, reason: 'internal_error' })),
        Effect.andThen(internalError),
      );
    }),
  );

  return {
    token_type: 'oidc_install',
    token: rawToken,
    created: unixSecondsToIso(now),
    expires: unixSecondsToIso(expiresAt),
    registry: registryUrlWithSlash(registryUrl),
  } satisfies ExchangeOidcInstallTokenResponse;
});

/**
 * Writes a failure audit event and rejects the exchange as unauthorized.
 */
function rejectInstallExchange(
  event: InstallExchangeAuditEvent,
): Effect.Effect<never, OidcExchangeError | DatabaseError, Database | Hashing> {
  return writeInstallExchangeEvent(event).pipe(Effect.andThen(unauthorized));
}

/**
 * Writes a safe registry event for an install exchange attempt.
 */
function writeInstallExchangeEvent(
  event: InstallExchangeAuditEvent,
): Effect.Effect<void, DatabaseError, Database | Hashing> {
  return Effect.gen(function* () {
    const row = yield* installExchangeAuditRow(event);
    yield* persistOidcRejection(row, event);
  });
}

/**
 * Builds a safe audit row for an install exchange attempt.
 *
 * Raw JWTs, bearer tokens, provider subjects, and `jti` values are excluded; the subject is stored
 * only as a deterministic registry hash.
 */
const installExchangeAuditRow = Effect.fnUntraced(function* (event: InstallExchangeAuditEvent) {
  const subjectHash = event.subject === null ? null : yield* hashOidcSubject(event.subject);
  return {
    id: generatePrefixedId('evt'),
    eventType: event.success
      ? 'npm.oidc.install_exchange.success'
      : 'npm.oidc.install_exchange.failure',
    actorType: 'oidc' as const,
    actorTokenId: null,
    actorLabel: subjectHash,
    targetType: 'workload',
    targetId: event.workloadIds?.[0] ?? null,
    artifactKind: null,
    artifactName: null,
    artifactReference: null,
    ipAddress: null,
    userAgent: null,
    payloadJson: encodeJsonPayload({
      provider: event.provider,
      issuer: event.issuer,
      subjectHash,
      workloadIds: event.workloadIds ?? [],
      packageCount: event.packageCount ?? 0,
      scopeCount: event.scopeCount ?? 0,
      environment: event.environment ?? null,
      hasJti: event.hasJti,
      reason: event.reason,
      clientReported: event.clientMetadata,
    }),
    createdAt: event.now,
  } satisfies Insert<typeof auditLogs>;
});

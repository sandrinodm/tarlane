import type { WorkloadProviderId } from '@tarlane/trusted-publishing';

import { oidcReplayNonces } from '@tarlane/db';
import { Database, isUniqueConstraintViolation } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { Effect, Option, Redacted, Schema } from 'effect';

import { RegistryConfig } from '../runtime/config.ts';
import { DEFAULT_CLOCK_SKEW_SECONDS } from './jwt.ts';
import { hashOidcSubject } from './subjects.ts';

/**
 * Namespace used for deterministic replay `jti` hashes.
 *
 * This separates replay hashes from other registry hashes that may use the same SHA-256 or HMAC
 * algorithm.
 */
const REPLAY_HASH_NAMESPACE = 'tarlane-oidc-replay';

/**
 * Extra retention margin applied on top of the accepted clock skew.
 *
 * A nonce is kept until `exp + clock skew + margin`, and never for less than this many seconds
 * after the exchange, so a token cannot be replayed in the window where verification still accepts
 * it.
 */
const OIDC_REPLAY_RETENTION_SKEW_SECONDS = 60;

/**
 * Input used to derive the replay-safe hash of a provider JWT ID.
 *
 * The provider, issuer, and subject are included in the hash payload so equal `jti` values from
 * unrelated identities do not share storage keys. The raw subject participates in hash derivation
 * but is not persisted.
 */
export type HashOidcJwtIdInput = {
  /**
   * Optional deployment secret used as the HMAC key.
   *
   * Production Workers should configure this through `OIDC_REPLAY_HASH_SECRET`.
   */
  secret?: string | null;

  /**
   * Workload provider that issued the token.
   */
  provider: WorkloadProviderId;

  /**
   * OIDC issuer that signed the token.
   */
  issuer: string;

  /**
   * Provider subject claim from the verified token.
   */
  subject: string;

  /**
   * Raw JWT identifier claim to hash for replay storage.
   */
  jwtId: string;
};

/**
 * Input used to consume one OIDC replay nonce.
 *
 * The values match the `oidc_replay_nonces` primary key boundary plus the verified token expiry
 * used for opportunistic cleanup.
 */
export type ConsumeOidcReplayNonceInput = {
  /**
   * Workload provider that issued the token.
   */
  provider: WorkloadProviderId;

  /**
   * OIDC issuer that signed the token.
   */
  issuer: string;

  /**
   * Provider subject claim from the verified token.
   */
  subject: string;

  /**
   * Raw JWT identifier claim to consume.
   */
  jwtId: string;

  /**
   * Identifier an earlier release recorded for the same token, or null when it did not change.
   *
   * It is only looked up, never stored: an unexpired row under it rejects the token as a replay.
   */
  priorJwtId?: string | null;

  /**
   * Unix timestamp when the verified source JWT expires.
   */
  expiresAt: number;

  /**
   * Unix timestamp used for cleanup and row creation.
   */
  nowSeconds: number;

  /**
   * Clock skew in seconds that JWT verification tolerates after `exp`.
   *
   * Defaults to the verifier default so retention always covers the window in which an expired
   * token is still accepted.
   */
  clockSkewSeconds?: number;
};

/**
 * Raised when an OIDC JWT ID cannot be consumed because it is empty or was already exchanged.
 */
class OidcReplayRejected extends Schema.TaggedError<OidcReplayRejected>()('OidcReplayRejected', {
  /**
   * Why the nonce was rejected.
   */
  reason: Schema.Literals(['replay_detected', 'invalid_jti']),
}) {}

/**
 * Hashes a raw OIDC JWT ID for replay storage.
 *
 * Production deployments should provide `OIDC_REPLAY_HASH_SECRET`; tests and local development fall
 * back to a deterministic namespaced SHA-256 hash.
 */
export function hashOidcJwtId(input: HashOidcJwtIdInput): Effect.Effect<string> {
  const payload = `${input.provider}\0${input.issuer}\0${input.subject}\0${input.jwtId}`;
  const secret = input.secret?.trim();
  return Effect.promise(async () =>
    secret === undefined || secret.length === 0
      ? crypto.subtle.digest(
          'SHA-256',
          new TextEncoder().encode(`${REPLAY_HASH_NAMESPACE}\0${payload}`),
        )
      : crypto.subtle.sign(
          'HMAC',
          await crypto.subtle.importKey(
            'raw',
            new TextEncoder().encode(secret),
            { name: 'HMAC', hash: 'SHA-256' },
            false,
            ['sign'],
          ),
          new TextEncoder().encode(payload),
        ),
  ).pipe(Effect.map((bytes) => `sha256:${base64UrlEncode(new Uint8Array(bytes))}`));
}

/**
 * Consumes a replay nonce by inserting its hashed `jti` and subject hash into D1.
 *
 * Raw `jti` and subject values are never persisted. A primary key conflict means the same provider,
 * issuer, subject, and JWT ID has already been exchanged. An unexpired row stored under
 * `priorJwtId` means the same; it is checked by the insert statement itself, so no other exchange
 * can run between the check and the write.
 */
export const consumeOidcReplayNonce = Effect.fn('consumeOidcReplayNonce')(function* (
  input: ConsumeOidcReplayNonceInput,
) {
  if (input.jwtId.length === 0) {
    return yield* new OidcReplayRejected({ reason: 'invalid_jti' });
  }

  const database = yield* Database;
  const { oidcReplayHashSecret } = yield* RegistryConfig;
  yield* database.query(
    'oidcReplay.prune',
    (db) =>
      db`DELETE FROM "npm_oidc_replay_nonces"
WHERE "npm_oidc_replay_nonces"."expires_at" <= ${input.nowSeconds}`,
  );

  const hashInput: HashOidcJwtIdInput = {
    provider: input.provider,
    issuer: input.issuer,
    subject: input.subject,
    jwtId: input.jwtId,
  };
  if (Option.isSome(oidcReplayHashSecret)) {
    hashInput.secret = Redacted.value(oidcReplayHashSecret.value);
  }

  const jtiHash = yield* hashOidcJwtId(hashInput);
  const priorJwtId = input.priorJwtId ?? null;
  const priorJtiHash =
    priorJwtId === null ? null : yield* hashOidcJwtId({ ...hashInput, jwtId: priorJwtId });
  const subjectHash = yield* hashOidcSubject(input.subject);
  const clockSkewSeconds = input.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
  const replayExpiresAt = Math.max(
    input.expiresAt + clockSkewSeconds + OIDC_REPLAY_RETENTION_SKEW_SECONDS,
    input.nowSeconds + OIDC_REPLAY_RETENTION_SKEW_SECONDS,
  );

  // Without a prior identifier the comparison with NULL matches no row, so the insert always runs.
  const inserted = yield* database
    .query('oidcReplay.consume', (db) =>
      Sql.rows(
        { jtiHash: oidcReplayNonces.fields.jtiHash },
        db`INSERT INTO "npm_oidc_replay_nonces" ("provider", "issuer", "subject_hash", "jti_hash", "expires_at", "created_at")
SELECT ${input.provider}, ${input.issuer}, ${subjectHash}, ${jtiHash}, ${replayExpiresAt}, ${input.nowSeconds}
WHERE NOT EXISTS (SELECT 1 FROM "npm_oidc_replay_nonces" AS "prior"
WHERE "prior"."provider" = ${input.provider} AND "prior"."issuer" = ${input.issuer} AND "prior"."subject_hash" = ${subjectHash} AND "prior"."jti_hash" = ${priorJtiHash} AND "prior"."expires_at" > ${input.nowSeconds})
RETURNING "jti_hash" AS "jtiHash"`,
      ),
    )
    .pipe(
      Effect.catchIf(isUniqueConstraintViolation, () =>
        Effect.fail(new OidcReplayRejected({ reason: 'replay_detected' })),
      ),
    );
  if (inserted.length === 0) {
    return yield* new OidcReplayRejected({ reason: 'replay_detected' });
  }

  return undefined;
});

/**
 * Encodes replay hash bytes as URL-safe base64 without padding.
 */
function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

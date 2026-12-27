import { Schema } from 'effect';

import { table } from '../../shared.ts';
import { workloadProviders } from '../../workloads/index.ts';

/**
 * Consumed OIDC JWT identifiers used for replay protection.
 *
 * Each row records a hashed `jti` for one provider, issuer, and subject hash until the source JWT
 * expires. Raw `sub` and `jti` claims are never stored.
 */
export const oidcReplayNonces = table(
  'npm_oidc_replay_nonces',
  {
    /**
     * OIDC provider that issued the token.
     *
     * This mirrors the provider id used by workload provider adapters.
     */
    provider: Schema.Literals(workloadProviders),

    /**
     * OIDC issuer that signed the token.
     *
     * The issuer remains part of the replay boundary so provider namespaces do not collide.
     */
    issuer: Schema.String,

    /**
     * Namespaced hash of the provider subject claim from the verified token.
     *
     * Scoping by subject hash prevents unrelated identities with the same `jti` value from
     * colliding without storing the raw subject.
     */
    subjectHash: Schema.String,

    /**
     * HMAC or namespaced hash of the raw JWT `jti`.
     *
     * This avoids persisting replay identifiers directly while preserving a deterministic conflict
     * key.
     */
    jtiHash: Schema.String,

    /**
     * Unix timestamp when the source OIDC JWT expires.
     *
     * Replay rows can be safely removed after this point because the token assertion is rejected
     * from then on.
     */
    expiresAt: Schema.Int,

    /**
     * Unix timestamp when the replay nonce was recorded.
     *
     * This supports operational diagnostics and age-based cleanup checks.
     */
    createdAt: Schema.Int,
  },
  ['createdAt'],
);

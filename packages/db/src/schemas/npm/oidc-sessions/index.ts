import { Schema } from 'effect';

import { table } from '../../shared.ts';
import { workloadProviders } from '../../workloads/index.ts';

/**
 * Kinds of OIDC sessions.
 *
 * `publish` sessions come from npm's package exchange and can publish one package; `install`
 * sessions are read-only and cover every package and scope granted to the matching workloads.
 */
export const oidcSessionKinds = ['publish', 'install'] as const;

/**
 * Kind of an OIDC session.
 */
export type OidcSessionKind = (typeof oidcSessionKinds)[number];

/**
 * Short-lived OIDC sessions mapped to temporary registry tokens.
 *
 * A session records the external CI or Vercel identity that was exchanged for an `oidc_session`
 * token so installs and publishes can be audited back to a workflow run or deployment. The
 * workloads that authorized it are linked in `npm_oidc_session_workloads`.
 */
export const oidcSessions = table(
  'npm_oidc_sessions',
  {
    /**
     * Temporary token representing this OIDC session.
     *
     * The token row owns expiry/revocation mechanics while this row stores the OIDC-specific
     * evidence.
     */
    tokenId: Schema.String,

    /**
     * Session kind: `publish` for npm's package exchange, `install` for the read-only install
     * exchange.
     */
    kind: Schema.Literals(oidcSessionKinds),

    /**
     * OIDC provider that issued the exchanged token.
     */
    provider: Schema.Literals(workloadProviders),

    /**
     * Namespaced hash of the provider-specific subject claim.
     *
     * The raw OIDC `sub` claim can contain repository or project identity, so durable session rows
     * store only the deterministic registry hash.
     */
    providerSubjectHash: Schema.String,

    /**
     * Repository string from the OIDC token, usually `owner/name`.
     *
     * It is stored as asserted so audit logs can compare it with the matching workload. Vercel
     * sessions store `<team slug>/<project name>` for display.
     */
    repository: Schema.String,

    /**
     * Git ref that produced the OIDC token.
     *
     * This helps correlate publishes with branches, tags, or pull request refs.
     */
    ref: Schema.NullOr(Schema.String),

    /**
     * Commit SHA from the workflow run.
     *
     * This connects a publish to exact source content for provenance and audit.
     */
    sha: Schema.NullOr(Schema.String),

    /**
     * GitHub Actions run identifier.
     *
     * Operators can use this to jump from a registry event to the workflow run.
     */
    runId: Schema.NullOr(Schema.String),

    /**
     * GitHub Actions run attempt identifier.
     *
     * Multiple attempts can share a run id, so this preserves the exact attempt that minted the
     * session.
     */
    runAttempt: Schema.NullOr(Schema.String),

    /**
     * Workflow reference asserted by the provider.
     *
     * This is stored separately from the workload selectors so audit can show what was actually
     * presented.
     */
    workflowRef: Schema.NullOr(Schema.String),

    /**
     * CI or Vercel environment asserted by the provider.
     *
     * Null means the workflow did not use or assert an environment.
     */
    environment: Schema.NullOr(Schema.String),

    /**
     * Unverified client-reported metadata as a JSON object, such as a Vercel deployment id or git
     * SHA; used for audit only.
     */
    clientMetadataJson: Schema.String,

    /**
     * Unix timestamp when the temporary session expires.
     *
     * Auth middleware should reject the associated token after this point even if the token row has
     * not been explicitly revoked.
     */
    expiresAt: Schema.Int,

    /**
     * Unix timestamp when the session was created.
     *
     * This records exchange time, not necessarily workflow start time.
     */
    createdAt: Schema.Int,
  },
  ['kind', 'clientMetadataJson', 'createdAt'],
);

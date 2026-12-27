import { Schema } from 'effect';

import { isNamedConstraintViolation, sql } from '../../sql.ts';
import { table } from '../shared.ts';

/**
 * OIDC providers a workload identity can come from.
 *
 * GitHub Actions, GitLab CI/CD, and CircleCI match npm's trusted publisher claim shapes; Vercel
 * deployments use their own claim shape.
 */
export const workloadProviders = ['github', 'gitlab', 'circleci', 'vercel'] as const;

/**
 * OIDC provider of a workload.
 */
export type WorkloadProvider = (typeof workloadProviders)[number];

/**
 * How a workload was created.
 *
 * `dashboard` workloads are created by administrators, `npm_trust` workloads by `npm trust`, and
 * `migration` workloads from former trusted publishers.
 */
export const workloadOrigins = ['dashboard', 'npm_trust', 'migration'] as const;

/**
 * How a workload was created.
 */
export type WorkloadOrigin = (typeof workloadOrigins)[number];

/**
 * Machine identities from CI/CD and Vercel OIDC tokens.
 *
 * A workload holds no permissions itself; registry grants such as `npm_workload_grants` give it
 * access. Exchanges look workloads up by the immutable subject ids in a verified token and then
 * apply the provider-specific selectors stored in `claims_json`.
 */
export const workloads = table(
  'workloads',
  {
    /**
     * Stable workload identifier (`wl_…`).
     */
    id: Schema.String,

    /**
     * Display name, 1–100 characters; not unique.
     */
    name: Schema.String,

    /**
     * Optional description of up to 500 characters.
     */
    description: Schema.NullOr(Schema.String),

    /**
     * OIDC provider that issues tokens for this workload.
     */
    provider: Schema.Literals(workloadProviders),

    /**
     * Provider-specific selectors as a JSON object.
     *
     * GitHub, GitLab, and CircleCI use npm's trusted publisher claim shape so `npm trust list`
     * round-trips; Vercel uses its own shape.
     */
    claimsJson: Schema.String,

    /**
     * Immutable owner id: GitHub owner id, GitLab namespace id, CircleCI organization id, or Vercel
     * team id.
     */
    subjectOwnerId: Schema.String,

    /**
     * Immutable subject id: GitHub repository id, GitLab project id, CircleCI project id, or Vercel
     * project id.
     */
    subjectId: Schema.String,

    /**
     * Display-only owner label, such as a GitHub owner, GitLab namespace, or Vercel team slug;
     * never used for matching.
     */
    subjectOwnerLabel: Schema.NullOr(Schema.String),

    /**
     * Display-only subject label, such as a repository or Vercel project name; never used for
     * matching.
     */
    subjectLabel: Schema.NullOr(Schema.String),

    /**
     * OIDC audience required at exchange time, captured when the workload was created.
     */
    audience: Schema.String,

    /**
     * Lifetime of read-only install tokens in seconds, between 300 and 3600.
     */
    readTokenTtlSeconds: Schema.Int,

    /**
     * Boolean flag; disabled workloads never match an exchange.
     */
    enabled: Schema.Int,

    /**
     * How the workload was created.
     */
    origin: Schema.Literals(workloadOrigins),

    /**
     * Dashboard user who created the workload, kept null after that user is removed.
     */
    createdByUserId: Schema.NullOr(Schema.String),

    /**
     * Registry token that created the workload through `npm trust`, kept null after that token is
     * removed.
     */
    createdByTokenId: Schema.NullOr(Schema.String),

    /**
     * Authorization version, bumped by triggers whenever a change reduces what the workload's
     * sessions may do: disable, a shorter read token lifetime, any selector, identity or audience
     * change, grant removal (also by cascade from a package, organization or workload), a grant
     * downgrade (publish to read, a removed action, a moved target), and an organization archive or
     * scope change. Increases (enable, a longer lifetime, grant upgrades, unarchive) and renames do
     * not bump. The dashboard's "Revoke sessions" bumps it explicitly. Exchanges persist their
     * session only while it still matches.
     */
    authVersion: Schema.Int,

    /**
     * Unix timestamp of the most recent successful token exchange.
     */
    lastExchangedAt: Schema.NullOr(Schema.Int),

    /**
     * Unix timestamp for when the workload was created.
     */
    createdAt: Schema.Int,

    /**
     * Unix timestamp for the most recent workload update.
     */
    updatedAt: Schema.Int,
  },
  ['readTokenTtlSeconds', 'enabled', 'origin', 'authVersion', 'createdAt', 'updatedAt'],
);

/**
 * Name of the CHECK constraint used as a batch abort primitive: a statement `UPDATE workloads SET
 * auth_version = -1 WHERE <violated condition>` fails with it and rolls the whole D1 batch back.
 */
const WORKLOAD_GUARD_CONSTRAINT = 'workloads_auth_version_check';

/**
 * Whether an error (or any cause in its chain) is a tripped workload guard.
 */
export function isWorkloadGuardViolation(error: unknown): boolean {
  return isNamedConstraintViolation(error, WORKLOAD_GUARD_CONSTRAINT);
}

/**
 * `WHERE` clause for a guard statement that aborts the batch when the installation already has
 * `max` workloads. Queue `UPDATE workloads SET auth_version = -1 WHERE <this>` before the insert
 * that creates a workload; it matches one existing row only at capacity.
 */
export function workloadCapacityExceeded(max: number) {
  return sql`rowid = (SELECT min(rowid) FROM workloads) AND (SELECT count(*) FROM workloads) >= ${max}`;
}

import type { Insert, auditLogs, oidcSessions } from '@tarlane/db';
import type { DatabaseClient, DatabaseError } from '@tarlane/db/d1';
import type { BatchItem } from '@tarlane/db/sql';
import type {
  VerifiedProviderClaims,
  WorkloadProviderAdapter,
  WorkloadProviderId,
} from '@tarlane/trusted-publishing';

import { isWorkloadGuardViolation, tokens, workloads } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Schema } from 'effect';

import { unixSeconds } from '../runtime/time.ts';
import { logUnverifiedExchangeFailure, readUnverifiedOidcClaims, unauthorized } from './shared.ts';

/**
 * How many `cause` links to follow when looking for a foreign key failure.
 */
const MAX_ERROR_CAUSE_DEPTH = 10;

/**
 * `npm_token_scopes` rows per insert statement (five parameters per row).
 */
const SCOPE_ROWS_PER_STATEMENT = Sql.rowsPerStatement(5);

/**
 * Workloads checked per guard statement (three per workload and one for the update).
 */
const GUARD_WORKLOADS_PER_STATEMENT = Sql.rowsPerStatement(3, 1);

/**
 * CircleCI organization issuer pattern used to extract the organization UUID for D1 gating before
 * outbound OIDC discovery fetches.
 */
const CIRCLECI_ISSUER_PATTERN =
  /^https:\/\/oidc\.circleci\.com\/org\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * `npm_oidc_session_workloads` rows per insert statement (two parameters per row).
 */
const LINK_ROWS_PER_STATEMENT = Sql.rowsPerStatement(2);

/**
 * Enabled workload whose identity matched a verified OIDC token.
 */
export type MatchedWorkload = {
  /**
   * Workload id (`wl_…`).
   */
  id: string;

  /**
   * Display name, used to name minted tokens.
   */
  name: string;

  /**
   * Lifetime of read-only install tokens minted for this workload.
   */
  readTokenTtlSeconds: number;

  /**
   * Authorization version read with the workload; the session is only persisted while the workload
   * still has it.
   */
  authVersion: number;
};

/**
 * Raised when a workload an exchange relied on was disabled, deleted or had its selectors or grants
 * reduced while the exchange was in flight. Nothing was written; callers answer with the generic
 * unauthorized failure.
 */
export class WorkloadAuthorizationChanged extends Schema.TaggedError<WorkloadAuthorizationChanged>()(
  'WorkloadAuthorizationChanged',
  {},
) {}

/**
 * Token scope row minted for an OIDC session.
 */
export type OidcSessionScope = {
  /**
   * `package` for one package name, `scope` for an organization scope (`@acme`).
   */
  entity: 'package' | 'scope';

  /**
   * Token action (`read`, `publish`, `stage`, `dist_tag`).
   */
  action: string;

  /**
   * Package name or organization scope.
   */
  target: string;
};

/**
 * Rows written for one minted OIDC session.
 */
export type PersistOidcSessionInput = {
  /**
   * `npm_tokens` row of kind `oidc_session`.
   */
  token: Insert<typeof tokens> & { id: string };

  /**
   * Scope rows granted to the token.
   */
  scopes: ReadonlyArray<OidcSessionScope>;

  /**
   * `npm_oidc_sessions` row describing the CI or deployment run.
   */
  session: Insert<typeof oidcSessions>;

  /**
   * Workloads linked to the session, with the authorization version each had when the exchange read
   * it; they also get `last_exchanged_at`.
   */
  workloads: ReadonlyArray<{ id: string; authVersion: number }>;

  /**
   * Success audit row, written in the same batch.
   */
  audit: Insert<typeof auditLogs>;

  /**
   * Unix timestamp of the exchange.
   */
  now: number;

  /**
   * Package name that must still exist in `npm_packages` when persisting a publish session.
   * Prevents an in-flight organization-granted publish exchange from minting a token after a
   * concurrent package purge.
   */
  requiredPackageName?: string;
};

/**
 * Checks whether an unpinned variable-issuer provider (such as CircleCI's per-org issuer) has at
 * least one enabled workload configured in D1 before performing outbound discovery or JWKS
 * fetches.
 */
export const hasEnabledUnpinnedIssuerWorkload = Effect.fn('hasEnabledUnpinnedIssuerWorkload')(
  function* (providerId: WorkloadProviderId, issuer: string) {
    if (providerId !== 'circleci') {
      return true;
    }

    const orgId = CIRCLECI_ISSUER_PATTERN.exec(issuer)?.[1];
    if (orgId === undefined) {
      return false;
    }

    const database = yield* Database;
    const row = yield* database.query('workloads.hasEnabledCircleCiOrg', (db) =>
      Sql.first(
        { id: workloads.fields.id },
        db`SELECT "workloads"."id"
FROM "workloads"
WHERE (("workloads"."provider" = ${'circleci'}) AND ("workloads"."subject_owner_id" = ${orgId}) AND ("workloads"."enabled" = ${1}))
LIMIT ${1}`,
      ),
    );
    return row !== undefined;
  },
);

/**
 * Gates unpinned variable-issuer providers (CircleCI per-org issuers) on an enabled D1 workload
 * before outbound discovery or JWKS fetches, rejecting unconfigured orgs with the generic 401.
 */
export const requireConfiguredUnpinnedIssuer = Effect.fnUntraced(function* (
  exchange: 'publish' | 'install',
  bearerToken: string,
) {
  const unverified = readUnverifiedOidcClaims(bearerToken);
  if (
    unverified.provider === 'circleci' &&
    unverified.issuer !== null &&
    !(yield* hasEnabledUnpinnedIssuerWorkload('circleci', unverified.issuer))
  ) {
    yield* logUnverifiedExchangeFailure(exchange, 'signing key unavailable', unverified);
    return yield* unauthorized;
  }

  return undefined;
});

/**
 * Finds the enabled workloads that accept a verified OIDC token.
 *
 * Candidates are looked up through the indexed immutable identity read from the token, then every
 * candidate is checked with the provider adapter, which also enforces the stored audience
 * snapshot.
 */
export const findMatchingWorkloads = Effect.fn('findMatchingWorkloads')(function* (input: {
  adapter: WorkloadProviderAdapter;
  verified: VerifiedProviderClaims;
  audience: string;
}) {
  const key = input.adapter.identityKeyFromToken(input.verified);
  if (key === null) {
    return [] as Array<MatchedWorkload>;
  }

  const database = yield* Database;
  const rows = yield* database.query('workloads.match', (db) =>
    Sql.rows(
      {
        id: workloads.fields.id,
        name: workloads.fields.name,
        provider: workloads.fields.provider,
        claimsJson: workloads.fields.claimsJson,
        subjectOwnerId: workloads.fields.subjectOwnerId,
        subjectId: workloads.fields.subjectId,
        audience: workloads.fields.audience,
        readTokenTtlSeconds: workloads.fields.readTokenTtlSeconds,
        authVersion: workloads.fields.authVersion,
      },
      db`SELECT "workloads"."id",
  "workloads"."name",
  "workloads"."provider",
  "workloads"."claims_json" AS "claimsJson",
  "workloads"."subject_owner_id" AS "subjectOwnerId",
  "workloads"."subject_id" AS "subjectId",
  "workloads"."audience",
  "workloads"."read_token_ttl_seconds" AS "readTokenTtlSeconds",
  "workloads"."auth_version" AS "authVersion"
FROM "workloads"
WHERE (("workloads"."provider" = ${input.adapter.id}) AND ("workloads"."subject_owner_id" = ${key.subjectOwnerId}) AND ("workloads"."subject_id" = ${key.subjectId}) AND ("workloads"."audience" = ${input.audience}) AND ("workloads"."enabled" = ${1}))
ORDER BY "workloads"."created_at", "workloads"."id"`,
    ),
  );
  return rows
    .filter((row) =>
      input.adapter.matches(
        {
          provider: row.provider,
          claimsJson: row.claimsJson,
          subjectOwnerId: row.subjectOwnerId,
          subjectId: row.subjectId,
          audience: row.audience,
        },
        input.verified,
      ),
    )
    .map((row): MatchedWorkload => ({
      id: row.id,
      name: row.name,
      readTokenTtlSeconds: row.readTokenTtlSeconds,
      authVersion: row.authVersion,
    }));
});

/**
 * Builds the statements that revoke every live OIDC session token minted for the given workloads
 * (same rule as the dashboard): tokens that are neither revoked nor expired and are linked to one
 * of the workloads.
 */
export function revokeWorkloadSessionsStatements(
  db: DatabaseClient,
  workloadIds: ReadonlyArray<string>,
  now: number,
) {
  return Sql.chunk([...new Set(workloadIds)]).map((ids) =>
    Sql.rows(
      { id: tokens.fields.id },
      db`UPDATE "npm_tokens" SET "revoked_at" = ${now}, "updated_at" = ${now}
WHERE (("npm_tokens"."revoked_at" IS NULL) AND ("npm_tokens"."expires_at" > ${now}) AND ("npm_tokens"."id" IN ${sql`(SELECT "npm_oidc_session_workloads"."token_id" AS "tokenId"
FROM "npm_oidc_session_workloads"
WHERE "npm_oidc_session_workloads"."workload_id" IN ${Sql.list(ids)})`}))
RETURNING "id"`,
    ),
  );
}

/**
 * Revokes every live OIDC session token minted for the given workloads and returns how many tokens
 * were revoked. `at` pins the Unix time in seconds the sessions are judged against; it defaults to
 * the current time.
 */
export const revokeWorkloadSessions = Effect.fn('revokeWorkloadSessions')(function* (
  workloadIds: ReadonlyArray<string>,
  at?: number,
) {
  const database = yield* Database;
  const now = at ?? (yield* unixSeconds);
  const results = yield* database.query('workloads.revokeSessions', (db) => {
    const batch = asBatch(revokeWorkloadSessionsStatements(db, workloadIds, now));
    return batch === null
      ? Effect.succeed<Array<Array<{ readonly id: string }>>>([])
      : Sql.batch(db, batch);
  });
  return results.reduce((count, rows) => count + rows.length, 0);
});

/**
 * Writes a minted OIDC session in one atomic D1 batch: the token, its scope rows, the session row,
 * links to every contributing workload, their `last_exchanged_at`, and the success audit row.
 *
 * Multi-row inserts and id lists are chunked to stay below D1's limit of 100 bound parameters per
 * statement.
 */
export const persistOidcSession = Effect.fn('persistOidcSession')(function* (
  input: PersistOidcSessionInput,
) {
  const database = yield* Database;
  const tokenId = input.token.id;
  const versions = new Map(
    input.workloads.map((workload) => [workload.id, workload.authVersion] as const),
  );
  const workloadIds = [...versions.keys()];
  if (input.requiredPackageName !== undefined && workloadIds.length === 0) {
    return yield* new WorkloadAuthorizationChanged();
  }

  yield* database
    .query('oidcSessions.persist', (db) => {
      const guardStatements: Array<BatchItem> = [
        ...Sql.chunk(workloadIds, GUARD_WORKLOADS_PER_STATEMENT).map(
          (ids) =>
            db`UPDATE "workloads" SET "auth_version" = ${-1}
WHERE ${Sql.or(
              ...ids.map((id) =>
                Sql.and(
                  sql`"workloads"."id" = ${id}`,
                  Sql.or(
                    sql`"workloads"."auth_version" <> ${versions.get(id) ?? -1}`,
                    sql`"workloads"."enabled" = ${0}`,
                  ),
                ),
              ),
            )}`,
        ),
        ...(input.requiredPackageName !== undefined && workloadIds[0] !== undefined
          ? [
              db`UPDATE "workloads" SET "auth_version" = ${-1}
WHERE (("workloads"."id" = ${workloadIds[0]}) AND NOT EXISTS (SELECT 1 FROM "npm_packages" WHERE "npm_packages"."name" = ${input.requiredPackageName}))`,
            ]
          : []),
      ];
      const tokenInsert: BatchItem = db`INSERT INTO "npm_tokens" ${db.insert(input.token)}`;
      const remainingStatements: Array<BatchItem> = [
        ...Sql.chunk(input.scopes, SCOPE_ROWS_PER_STATEMENT).map(
          (rows) =>
            db`INSERT INTO "npm_token_scopes" ${db.insert(
              Sql.nonEmpty(
                rows.map((scope) => ({
                  tokenId,
                  entity: scope.entity,
                  action: scope.action,
                  target: scope.target,
                  createdAt: input.now,
                })),
              ),
            )}`,
        ),
        db`INSERT INTO "npm_oidc_sessions" ${db.insert(input.session)}`,
        ...Sql.chunk(workloadIds, LINK_ROWS_PER_STATEMENT).map(
          (ids) =>
            db`INSERT INTO "npm_oidc_session_workloads" ${db.insert(Sql.nonEmpty(ids.map((workloadId) => ({ tokenId, workloadId }))))}`,
        ),
        ...Sql.chunk(workloadIds).map(
          (ids) =>
            db`UPDATE "workloads" SET "last_exchanged_at" = ${input.now}
WHERE "workloads"."id" IN ${Sql.list(ids)}`,
        ),
        db`INSERT INTO "audit_logs" ${db.insert(input.audit)}`,
      ];
      const [firstGuard, ...restGuards] = guardStatements;
      const batch: [BatchItem, ...Array<BatchItem>] =
        firstGuard === undefined
          ? [tokenInsert, ...remainingStatements]
          : [firstGuard, ...restGuards, tokenInsert, ...remainingStatements];
      return Sql.batch(db, batch);
    })
    .pipe(
      Effect.catchIf(isAuthorizationLost, () => Effect.fail(new WorkloadAuthorizationChanged())),
    );
  return undefined;
});

/**
 * Narrows a statement list to the non-empty tuple `db.batch` expects, or null when empty.
 */
function asBatch<T extends BatchItem>(statements: Array<T>): [T, ...Array<T>] | null {
  const [first, ...rest] = statements;
  return first === undefined ? null : [first, ...rest];
}

/**
 * Whether a failed persist batch lost its authorization: the guard statement tripped, or a
 * contributing workload was deleted (the link insert's foreign key fails).
 */
function isAuthorizationLost(error: DatabaseError): boolean {
  if (isWorkloadGuardViolation(error)) {
    return true;
  }

  let current: unknown = error;
  for (let depth = 0; depth < MAX_ERROR_CAUSE_DEPTH && current instanceof Error; depth += 1) {
    if (current.message.toUpperCase().includes('FOREIGN KEY')) {
      return true;
    }

    current = current.cause;
  }

  return false;
}

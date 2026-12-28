import { ownedWorkloadGrantIds } from '@/features/access/workload/reads.server.ts';
import { WebConfig } from '@/server/runtime/config.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { ResponseHeaders } from '@/server/runtime/request.server.ts';
import {
  parseWorkloadInput,
  selectWorkloadGrantRows,
  toWorkloadGrant,
} from '@/server/services/workloads.service.ts';
import { nowSeconds } from '@/server/utils.server.ts';
import { oidcSessions, tokens, workloads } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Option } from 'effect';

import type {
  WorkloadDetail,
  WorkloadSession,
  WorkloadSessionStatus,
  WorkloadSummary,
} from './model.ts';
import type { WorkloadRow } from './queries.server.ts';

import {
  grantCountsByWorkload,
  parseClientMetadata,
  selectGrantCounts,
  selectWorkloadRows,
  toWorkloadSummary,
  WorkloadIdSchema,
  workloadRevision,
} from './queries.server.ts';

/**
 * Cache header for responses that carry one user's workload data.
 */
const PRIVATE_NO_STORE = 'private, no-store';

/**
 * Most sessions `getWorkloadSessions` returns.
 */
const SESSION_LIST_LIMIT = 20;

/**
 * How many workload-list queries run at the same time.
 */
const LIST_QUERY_CONCURRENCY = 2;

/**
 * How many detail queries run at the same time.
 */
const DETAIL_QUERY_CONCURRENCY = 3;

/**
 * Matches the trailing slashes at the end of a registry URL.
 */
const TRAILING_SLASHES_PATTERN = /\/+$/u;

/**
 * Lists every workload; any signed-in user can view them.
 *
 * Guarded by the signed-in user check, which runs before the response header is set or any query
 * runs.
 */
export const listWorkloadsHandler = Effect.fn('workloads.listWorkloadsHandler')(function* () {
  yield* (yield* CurrentUser).required;
  yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE);
  const currentAudience = (yield* WebConfig).oidcAudience;
  const [rows, countRows] = yield* Effect.all(
    [
      db('workloads.list', (client) =>
        selectWorkloadRows(client, sql`ORDER BY "workloads"."name" ASC, "workloads"."id" ASC`),
      ),
      db('workloadGrants.countByWorkload', (client) => selectGrantCounts(client)),
    ],
    { concurrency: LIST_QUERY_CONCURRENCY },
  );
  const counts = grantCountsByWorkload(countRows);

  return rows.map((row) =>
    toWorkloadSummary(row, counts.get(row.id), currentAudience),
  ) satisfies Array<WorkloadSummary>;
});

/**
 * Loads one workload with its grants, or null when it does not exist; any signed-in user can view
 * it.
 *
 * The input is decoded first, then the signed-in user is checked, before the response header is set
 * or any query runs.
 */
export const getWorkloadHandler = Effect.fn('workloads.getWorkloadHandler')(function* (
  input: unknown,
) {
  const data = yield* parseWorkloadInput(WorkloadIdSchema)(input);
  const viewer = yield* (yield* CurrentUser).required;
  yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE);
  const row = yield* db('workloads.find', (client) =>
    Effect.map(
      selectWorkloadRows(client, sql`WHERE "workloads"."id" = ${data.workloadId}`),
      (result) => result[0],
    ),
  );
  if (row === undefined) {
    return null;
  }

  const config = yield* WebConfig;
  const [countRows, grantRows, related] = yield* loadWorkloadDetailRows(row);
  const counts = grantCountsByWorkload(countRows);
  return {
    ...toWorkloadSummary(row, counts.get(row.id), config.oidcAudience),
    revision: yield* workloadRevision(row),
    grants: grantRows.map(toWorkloadGrant),
    manageableGrantIds:
      viewer.role === 'admin' || grantRows.length === 0
        ? grantRows.map((grant) => grant.id)
        : yield* ownedWorkloadGrantIds(row.id, viewer.id),
    registryUrl: Option.getOrElse(
      Option.map(config.npmRegistryPublicUrl, trimTrailingSlashes),
      () => '',
    ),
    currentAudience: config.oidcAudience,
    relatedWorkloads: related.map((workload) => ({
      id: workload.id,
      name: workload.name,
      enabled: workload.enabled === 1,
    })),
  } satisfies WorkloadDetail;
});

/**
 * Reads the grant counts, the grants and the related workloads that the detail page shows for one
 * workload.
 */
const loadWorkloadDetailRows = Effect.fnUntraced(function* (row: WorkloadRow) {
  return yield* Effect.all(
    [
      db('workloadGrants.countForWorkload', (client) => selectGrantCounts(client, row.id)),
      db('workloadGrants.listForWorkload', (client) =>
        selectWorkloadGrantRows(
          client,
          sql`WHERE "npm_workload_grants"."workload_id" = ${row.id} ORDER BY "npm_workload_grants"."package_name" ASC, "npm_workload_grants"."organization_id" ASC, "npm_workload_grants"."id" ASC`,
        ),
      ),
      db('workloads.listRelated', (client) =>
        Sql.rows(
          {
            id: workloads.fields.id,
            name: workloads.fields.name,
            enabled: workloads.fields.enabled,
          },
          client`SELECT "workloads"."id", "workloads"."name", "workloads"."enabled"
FROM "workloads"
WHERE (("workloads"."provider" = ${row.provider}) AND ("workloads"."subject_owner_id" = ${row.subjectOwnerId}) AND ("workloads"."subject_id" = ${row.subjectId}) AND ("workloads"."id" <> ${row.id}))
ORDER BY "workloads"."name" ASC, "workloads"."id" ASC`,
        ),
      ),
    ],
    { concurrency: DETAIL_QUERY_CONCURRENCY },
  );
});

/**
 * Lists the 20 most recent OIDC sessions a workload contributed to; any signed-in user can view
 * them.
 *
 * Guarded like `getWorkload`: input, signed-in user, then header and query.
 */
export const getWorkloadSessionsHandler = Effect.fn('workloads.getWorkloadSessionsHandler')(
  function* (input: unknown) {
    const data = yield* parseWorkloadInput(WorkloadIdSchema)(input);
    yield* (yield* CurrentUser).required;
    yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE);
    const now = yield* nowSeconds;
    const rows = yield* db('workloadSessions.list', (client) =>
      Sql.rows(
        {
          tokenId: oidcSessions.fields.tokenId,
          tokenName: tokens.fields.name,
          kind: oidcSessions.fields.kind,
          provider: oidcSessions.fields.provider,
          repository: oidcSessions.fields.repository,
          ref: oidcSessions.fields.ref,
          sha: oidcSessions.fields.sha,
          runId: oidcSessions.fields.runId,
          runAttempt: oidcSessions.fields.runAttempt,
          workflowRef: oidcSessions.fields.workflowRef,
          environment: oidcSessions.fields.environment,
          clientMetadataJson: oidcSessions.fields.clientMetadataJson,
          createdAt: oidcSessions.fields.createdAt,
          expiresAt: oidcSessions.fields.expiresAt,
          revokedAt: tokens.fields.revokedAt,
          lastUsedAt: tokens.fields.lastUsedAt,
        },
        client`SELECT "npm_oidc_sessions"."token_id" AS "tokenId",
  "npm_tokens"."name" AS "tokenName",
  "npm_oidc_sessions"."kind",
  "npm_oidc_sessions"."provider",
  "npm_oidc_sessions"."repository",
  "npm_oidc_sessions"."ref",
  "npm_oidc_sessions"."sha",
  "npm_oidc_sessions"."run_id" AS "runId",
  "npm_oidc_sessions"."run_attempt" AS "runAttempt",
  "npm_oidc_sessions"."workflow_ref" AS "workflowRef",
  "npm_oidc_sessions"."environment",
  "npm_oidc_sessions"."client_metadata_json" AS "clientMetadataJson",
  "npm_oidc_sessions"."created_at" AS "createdAt",
  "npm_oidc_sessions"."expires_at" AS "expiresAt",
  "npm_tokens"."revoked_at" AS "revokedAt",
  "npm_tokens"."last_used_at" AS "lastUsedAt"
FROM "npm_oidc_session_workloads"
INNER JOIN "npm_oidc_sessions" ON "npm_oidc_sessions"."token_id" = "npm_oidc_session_workloads"."token_id"
INNER JOIN "npm_tokens" ON "npm_tokens"."id" = "npm_oidc_sessions"."token_id"
WHERE "npm_oidc_session_workloads"."workload_id" = ${data.workloadId}
ORDER BY "npm_oidc_sessions"."created_at" DESC, "npm_oidc_sessions"."token_id" DESC LIMIT ${SESSION_LIST_LIMIT}`,
      ),
    );
    return rows.map((row): WorkloadSession => ({
      tokenId: row.tokenId,
      tokenName: row.tokenName,
      kind: row.kind,
      provider: row.provider,
      repository: row.repository,
      ref: row.ref,
      sha: row.sha,
      runId: row.runId,
      runAttempt: row.runAttempt,
      workflowRef: row.workflowRef,
      environment: row.environment,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      revokedAt: row.revokedAt,
      lastUsedAt: row.lastUsedAt,
      status: sessionStatus(row, now),
      clientMetadata: parseClientMetadata(row.clientMetadataJson),
    }));
  },
);

/**
 * Status of a session at `now`. A revoked session stays revoked even after it has expired.
 */
function sessionStatus(
  session: { readonly revokedAt: number | null; readonly expiresAt: number },
  now: number,
): WorkloadSessionStatus {
  if (session.revokedAt !== null) {
    return 'revoked';
  }

  return session.expiresAt <= now ? 'expired' : 'active';
}

/**
 * Removes trailing slashes from a registry URL.
 */
function trimTrailingSlashes(url: string): string {
  return url.replace(TRAILING_SLASHES_PATTERN, '');
}

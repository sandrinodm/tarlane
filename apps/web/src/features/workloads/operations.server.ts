import { prefixedId } from '@/server/ids.server.ts';
import { WebConfig } from '@/server/runtime/config.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import {
  countLiveWorkloadSessions,
  findWorkloadWithIdentity,
  genericWorkloadFailure,
  loadWorkloadGrantsForAudit,
  normalizeWorkloadInput,
  parseWorkloadInput,
  resolveWorkloadIdentity,
  revokeWorkloadSessionsStatement,
  workloadAuditStatement,
  workloadConflict,
  WorkloadError,
  workloadGrantAuditStatement,
} from '@/server/services/workloads.service.ts';
import { nowSeconds } from '@/server/utils.server.ts';
import {
  DEFAULT_READ_TOKEN_TTL_SECONDS,
  WORKLOAD_STALE_MESSAGE,
} from '@/server/workloads.shared.ts';
import { isWorkloadGuardViolation, workloads } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect } from 'effect';

import type { CreateWorkloadResult, RevokeWorkloadSessionsResult } from './model.ts';
import type { WorkloadIdentityInput } from './writes.server.ts';

import {
  CreateWorkloadSchema,
  SetWorkloadEnabledSchema,
  UpdateWorkloadSchema,
  WorkloadIdSchema,
  workloadRevision,
} from './queries.server.ts';
import {
  getWorkloadHandler,
  getWorkloadSessionsHandler,
  listWorkloadsHandler,
} from './reads.server.ts';
import {
  assertIdentityUnique,
  assertWorkloadCapacity,
  changedFields,
  claimFieldsFor,
  identityChangedBetween,
  insertWorkload,
  nextWorkloadFields,
  workloadLimitReached,
  workloadNotFound,
  writeWorkloadUpdate,
} from './writes.server.ts';

export { getWorkloadHandler, getWorkloadSessionsHandler, listWorkloadsHandler };

/**
 * Creates a workload from provider claims; administrators only.
 *
 * GitHub and GitLab repositories are resolved to immutable ids, the current `OIDC_AUDIENCE` is
 * captured, and a workload with the same identity is refused.
 *
 * Order: input, administrator check, then selectors, the workload limit, the audience, the provider
 * lookup and the duplicate check, and only then the write.
 */
export const createWorkloadHandler = Effect.fn('workloads.createWorkloadHandler')(function* (
  input: unknown,
) {
  const data = yield* parseWorkloadInput(CreateWorkloadSchema)(input);
  const actor = yield* (yield* CurrentUser).admin;
  const normalized = yield* normalizeWorkloadInput(data.provider, data.claims, data);
  yield* assertWorkloadCapacity();

  const audience = (yield* WebConfig).oidcAudience;
  if (audience.trim().length === 0) {
    return yield* new WorkloadError({
      reason: 'invalid_input',
      message: 'OIDC_AUDIENCE is not configured. Set it before creating workloads.',
    });
  }

  const ids = yield* resolveWorkloadIdentity(normalized);
  const identity: WorkloadIdentityInput = {
    provider: data.provider,
    audience,
    subjectOwnerId: ids.subjectOwnerId,
    subjectId: ids.subjectId,
    claimsJson: normalized.claimsJson,
  };
  yield* assertIdentityUnique(identity);

  const id = yield* prefixedId('wl');
  const eventId = yield* prefixedId('evt');
  const now = yield* nowSeconds;
  const readTokenTtlSeconds = data.readTokenTtlSeconds ?? DEFAULT_READ_TOKEN_TTL_SECONDS;
  const failure = yield* insertWorkload({
    id,
    eventId,
    now,
    actor,
    data,
    readTokenTtlSeconds,
    identity,
    normalized,
  });
  if (failure !== undefined) {
    if (isWorkloadGuardViolation(failure)) {
      return yield* workloadLimitReached();
    }

    // A concurrent request may have created the same identity between the check
    // and the insert.
    yield* assertIdentityUnique(identity);
    return yield* genericWorkloadFailure(
      'workload.create_failed',
      'Could not create the workload. Try again in a moment.',
      failure.cause,
    );
  }

  return { id } satisfies CreateWorkloadResult;
});

/**
 * Edits a workload's name, description, read token lifetime, selectors, or labels; administrators
 * only.
 *
 * Changing selectors, immutable ids, or the token lifetime revokes the workload's live tokens so
 * running jobs re-exchange under the new rules.
 *
 * Order: input, administrator check, workload lookup, revision check, selectors and provider
 * lookup, duplicate check, and only then the batch.
 */
export const updateWorkloadHandler = Effect.fn('workloads.updateWorkloadHandler')(function* (
  input: unknown,
) {
  const data = yield* parseWorkloadInput(UpdateWorkloadSchema)(input);
  const actor = yield* (yield* CurrentUser).admin;
  const current = yield* db('workloads.findForUpdate', (client) =>
    Sql.readFirst(
      workloads,
      client`SELECT *
FROM "workloads"
WHERE "workloads"."id" = ${data.workloadId}`,
    ),
  );
  if (current === undefined) {
    return yield* workloadNotFound();
  }

  if (data.revision !== undefined && data.revision !== (yield* workloadRevision(current))) {
    return yield* new WorkloadError({ reason: 'conflict', message: WORKLOAD_STALE_MESSAGE });
  }

  const next = nextWorkloadFields(current, data);
  if (data.claims !== undefined) {
    Object.assign(next, yield* claimFieldsFor(current, data.claims, next));
  } else if (current.provider !== 'vercel') {
    // Labels of GitHub, GitLab, and CircleCI workloads come from their claims.
    next.subjectOwnerLabel = current.subjectOwnerLabel;
    next.subjectLabel = current.subjectLabel;
  }

  const changes = changedFields(current, next);
  if (Object.keys(changes).length === 0) {
    return { ok: true, updated: false };
  }

  const identityChanged = identityChangedBetween(current, next);
  if (identityChanged) {
    const existing = yield* findWorkloadWithIdentity(
      {
        provider: current.provider,
        audience: current.audience,
        subjectOwnerId: next.subjectOwnerId,
        subjectId: next.subjectId,
        claimsJson: next.claimsJson,
      },
      current.id,
    );
    if (existing !== null) {
      return yield* workloadConflict(existing);
    }
  }

  const revokesSessions =
    identityChanged || next.readTokenTtlSeconds !== current.readTokenTtlSeconds;
  const eventId = yield* prefixedId('evt');
  const now = yield* nowSeconds;
  const updatedRows = yield* writeWorkloadUpdate({
    current,
    next,
    changes,
    revokesSessions,
    eventId,
    now,
    actor,
  });
  if (updatedRows.length === 0) {
    return yield* workloadNotFound();
  }

  return { ok: true, updated: true };
});

/**
 * Enables or disables a workload; administrators only. Disabling revokes its live tokens.
 */
export const setWorkloadEnabledHandler = Effect.fn('workloads.setWorkloadEnabledHandler')(
  function* (input: unknown) {
    const data = yield* parseWorkloadInput(SetWorkloadEnabledSchema)(input);
    const actor = yield* (yield* CurrentUser).admin;
    const current = yield* db('workloads.findState', (client) =>
      Sql.first(
        {
          id: workloads.fields.id,
          name: workloads.fields.name,
          provider: workloads.fields.provider,
          enabled: workloads.fields.enabled,
        },
        client`SELECT "workloads"."id",
  "workloads"."name",
  "workloads"."provider",
  "workloads"."enabled"
FROM "workloads"
WHERE "workloads"."id" = ${data.workloadId}`,
      ),
    );
    if (current === undefined) {
      return yield* workloadNotFound();
    }

    if ((current.enabled === 1) === data.enabled) {
      return { ok: true, updated: false };
    }

    const eventId = yield* prefixedId('evt');
    const now = yield* nowSeconds;
    yield* db('workloads.setEnabledBatch', (client) =>
      Sql.batch(client, [
        client`UPDATE "workloads" SET "enabled" = ${data.enabled ? 1 : 0}, "updated_at" = ${now}
WHERE "workloads"."id" = ${current.id}`,
        ...(data.enabled ? [] : [revokeWorkloadSessionsStatement(client, current.id, now)]),
        workloadAuditStatement(client, {
          id: eventId,
          eventType: data.enabled ? 'workload.enable' : 'workload.disable',
          actor: { userId: actor.id, label: actor.email },
          workload: current,
          now,
        }),
      ]),
    );

    return { ok: true, updated: true };
  },
);

/**
 * Revokes every live token issued to a workload; administrators only.
 *
 * Also bumps the workload's authorization version, so an exchange that read the workload before the
 * revoke fails instead of minting a new token.
 */
export const revokeWorkloadSessionsHandler = Effect.fn('workloads.revokeWorkloadSessionsHandler')(
  function* (input: unknown) {
    const data = yield* parseWorkloadInput(WorkloadIdSchema)(input);
    const actor = yield* (yield* CurrentUser).admin;
    const workload = yield* db('workloads.findIdentity', (client) =>
      Sql.first(
        {
          id: workloads.fields.id,
          name: workloads.fields.name,
          provider: workloads.fields.provider,
        },
        client`SELECT "workloads"."id", "workloads"."name", "workloads"."provider"
FROM "workloads"
WHERE "workloads"."id" = ${data.workloadId}`,
      ),
    );
    if (workload === undefined) {
      return yield* workloadNotFound();
    }

    const now = yield* nowSeconds;
    const live = yield* countLiveWorkloadSessions(workload.id, now);
    const eventId = yield* prefixedId('evt');
    const [revoked] = yield* db('workloads.revokeSessionsBatch', (client) =>
      Sql.batch(client, [
        revokeWorkloadSessionsStatement(client, workload.id, now),
        // Bump the authorization version as well, so an exchange already in
        // flight cannot mint a token after the revoke: nothing minted before
        // now survives.
        client`UPDATE "workloads" SET "auth_version" = "workloads"."auth_version" + 1
WHERE "workloads"."id" = ${workload.id}`,
        workloadAuditStatement(client, {
          id: eventId,
          eventType: 'workload.sessions.revoke',
          actor: { userId: actor.id, label: actor.email },
          workload,
          payload: { revoked: live },
          now,
        }),
      ]),
    );
    return { revoked: revoked.length } satisfies RevokeWorkloadSessionsResult;
  },
);

/**
 * Deletes a workload and its grants; administrators only.
 *
 * Live tokens are revoked first, and each grant gets its own `npm.workload_grant.delete` audit
 * event. Missing workloads are ignored.
 */
export const deleteWorkloadHandler = Effect.fn('workloads.deleteWorkloadHandler')(function* (
  input: unknown,
) {
  const data = yield* parseWorkloadInput(WorkloadIdSchema)(input);
  const actor = yield* (yield* CurrentUser).admin;
  const workload = yield* db('workloads.findForDelete', (client) =>
    Sql.first(
      {
        id: workloads.fields.id,
        name: workloads.fields.name,
        provider: workloads.fields.provider,
        origin: workloads.fields.origin,
      },
      client`SELECT "workloads"."id",
  "workloads"."name",
  "workloads"."provider",
  "workloads"."origin"
FROM "workloads"
WHERE "workloads"."id" = ${data.workloadId}`,
    ),
  );
  if (workload === undefined) {
    return { ok: true, deleted: false };
  }

  const grants = yield* loadWorkloadGrantsForAudit(
    sql`"npm_workload_grants"."workload_id" = ${workload.id}`,
  );
  const now = yield* nowSeconds;
  const auditActor = { userId: actor.id, label: actor.email };
  // One id per grant event plus one for the workload event; drawn in order, so sequential.
  const grantEvents = yield* Effect.forEach(
    grants,
    (grant) => Effect.map(prefixedId('evt'), (id) => ({ id, grant })),
    {
      concurrency: 1,
    },
  );
  const eventId = yield* prefixedId('evt');
  yield* db('workloads.deleteBatch', (client) =>
    Sql.batch(client, [
      // Revoke before deleting: the delete cascades away the session links this statement reads.
      revokeWorkloadSessionsStatement(client, workload.id, now),
      ...grantEvents.map(({ id, grant }) =>
        workloadGrantAuditStatement(client, {
          id,
          eventType: 'npm.workload_grant.delete',
          actor: auditActor,
          grant,
          extraPayload: { reason: 'workload_deleted' },
          now,
        }),
      ),
      client`DELETE FROM "workloads"
WHERE "workloads"."id" = ${workload.id}`,
      workloadAuditStatement(client, {
        id: eventId,
        eventType: 'workload.delete',
        actor: auditActor,
        workload,
        payload: { origin: workload.origin, grantCount: grants.length },
        now,
      }),
    ]),
  );

  return { ok: true, deleted: true };
});

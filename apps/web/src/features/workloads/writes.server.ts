import type { Fragment } from '@tarlane/db/sql';

import { db } from '@/server/runtime/db.server.ts';
import {
  canonicalStoredClaimsJson,
  findWorkloadWithIdentity,
  normalizeWorkloadInput,
  resolveWorkloadIdentity,
  revokeWorkloadSessionsStatement,
  workloadAuditStatement,
  workloadAuditStatementIfExists,
  workloadConflict,
  WorkloadError,
} from '@/server/services/workloads.service.ts';
import { WORKLOAD_NOT_FOUND_MESSAGE, WORKLOAD_STALE_MESSAGE } from '@/server/workloads.shared.ts';
import { isWorkloadGuardViolation, workloadCapacityExceeded, workloads } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { MAX_WORKLOADS } from '@tarlane/trusted-publishing';
import { Effect, Schema } from 'effect';

import type { CreateWorkloadSchema, UpdateWorkloadSchema } from './queries.server.ts';

import { parseClaims, repositoryUnchanged } from './queries.server.ts';

/**
 * Builds the failure for a workload that does not exist.
 */
export const workloadNotFound = () =>
  new WorkloadError({ reason: 'not_found', message: WORKLOAD_NOT_FOUND_MESSAGE });

/**
 * Builds the failure for a registry that already holds the maximum number of workloads.
 */
export const workloadLimitReached = () =>
  new WorkloadError({
    reason: 'limit',
    message: `Tarlane supports at most ${MAX_WORKLOADS} workloads.`,
  });

/**
 * Workload fields whose change can reduce what sessions may do; a write that replaces one is
 * guarded by the authorization version.
 */
const AUTHORITY_KEYS: ReadonlySet<string> = new Set([
  'claimsJson',
  'subjectOwnerId',
  'subjectId',
  'readTokenTtlSeconds',
]);

/**
 * Ordered list of mutable workload columns tracked during an edit.
 */
const WORKLOAD_FIELD_KEYS = [
  'name',
  'description',
  'readTokenTtlSeconds',
  'claimsJson',
  'subjectOwnerId',
  'subjectId',
  'subjectOwnerLabel',
  'subjectLabel',
] as const;

/**
 * Mutable workload column key.
 */
type WorkloadFieldKey = (typeof WORKLOAD_FIELD_KEYS)[number];

/**
 * A stored workload row, as the update handler reads it.
 */
export type StoredWorkload = typeof workloads.Type;

/**
 * The identity a workload is unique by: provider, audience, immutable ids and the canonical claims.
 */
export type WorkloadIdentityInput = Parameters<typeof findWorkloadWithIdentity>[0];

/**
 * Claims after normalization, with the identity fields a provider resolves.
 */
type NormalizedWorkload = Effect.Success<ReturnType<typeof normalizeWorkloadInput>>;

/**
 * Decoded body of an update request.
 */
type WorkloadUpdateInput = typeof UpdateWorkloadSchema.Type;

/**
 * Columns an update may change, with the values they hold once it applies.
 */
export type WorkloadFields = ReturnType<typeof nextWorkloadFields>;

/**
 * Everything `insertWorkload` writes for a new workload.
 */
export type NewWorkloadWrite = {
  /**
   * Identifier of the new workload.
   */
  readonly id: string;

  /**
   * Identifier of the audit event that records the creation.
   */
  readonly eventId: string;

  /**
   * Unix timestamp of the write, in seconds.
   */
  readonly now: number;

  /**
   * Administrator who creates the workload.
   */
  readonly actor: { readonly id: string; readonly email: string };

  /**
   * Decoded request fields that the workload row stores.
   */
  readonly data: Pick<typeof CreateWorkloadSchema.Type, 'name' | 'description' | 'provider'>;

  /**
   * Read token lifetime in seconds, after the default is applied.
   */
  readonly readTokenTtlSeconds: number;

  /**
   * Identity the workload is unique by.
   */
  readonly identity: WorkloadIdentityInput;

  /**
   * Claims after normalization, with the display labels.
   */
  readonly normalized: NormalizedWorkload;
};

/**
 * Everything `writeWorkloadUpdate` writes for an edit.
 */
export type WorkloadUpdateWrite = {
  /**
   * Workload row as it is stored before the edit.
   */
  readonly current: StoredWorkload;

  /**
   * Columns after the edit.
   */
  readonly next: WorkloadFields;

  /**
   * Columns that differ, with the before and after values for the audit event.
   */
  readonly changes: ReturnType<typeof changedFields>;

  /**
   * Whether the edit revokes the workload's live tokens.
   */
  readonly revokesSessions: boolean;

  /**
   * Identifier of the audit event that records the edit.
   */
  readonly eventId: string;

  /**
   * Unix timestamp of the write, in seconds.
   */
  readonly now: number;

  /**
   * Administrator who makes the edit.
   */
  readonly actor: { readonly id: string; readonly email: string };
};

/**
 * Fails when the registry already holds `MAX_WORKLOADS` workloads.
 */
export const assertWorkloadCapacity = Effect.fnUntraced(function* () {
  const total = yield* db('workloads.count', (client) =>
    Sql.first(
      { total: Schema.Number },
      client`SELECT count(*) AS "total"
FROM "workloads"`,
    ),
  );
  if ((total?.total ?? 0) >= MAX_WORKLOADS) {
    return yield* workloadLimitReached();
  }

  return undefined;
});

/**
 * Fails when another workload already has this identity.
 */
export const assertIdentityUnique = Effect.fnUntraced(function* (identity: WorkloadIdentityInput) {
  const existing = yield* findWorkloadWithIdentity(identity);
  if (existing !== null) {
    return yield* workloadConflict(existing);
  }

  return undefined;
});

/**
 * Writes a new workload and its audit event in one batch. Returns the failure when the batch is
 * refused, or `undefined` when it was written.
 */
export const insertWorkload = Effect.fnUntraced(function* (write: NewWorkloadWrite) {
  const { id, eventId, now, actor, data, readTokenTtlSeconds, identity, normalized } = write;
  const database = yield* Database;
  const failure = yield* database
    .query('workloads.createBatch', (client) =>
      Sql.batch(client, [
        // Aborts the batch when a concurrent create took the last slot.
        client`UPDATE "workloads" SET "auth_version" = ${-1}
WHERE ${workloadCapacityExceeded(MAX_WORKLOADS)}`,
        client`INSERT INTO "workloads" ${client.insert({
          id,
          name: data.name,
          description: data.description,
          ...identity,
          subjectOwnerLabel: normalized.subjectOwnerLabel,
          subjectLabel: normalized.subjectLabel,
          readTokenTtlSeconds,
          enabled: 1,
          origin: 'dashboard',
          createdByUserId: actor.id,
          createdByTokenId: null,
          createdAt: now,
          updatedAt: now,
        })}`,
        workloadAuditStatement(client, {
          id: eventId,
          eventType: 'workload.create',
          actor: { userId: actor.id, label: actor.email },
          workload: { id, name: data.name, provider: data.provider },
          payload: {
            origin: 'dashboard',
            audience: identity.audience,
            claims: normalized.claims,
            subjectOwnerId: identity.subjectOwnerId,
            subjectId: identity.subjectId,
            subjectOwnerLabel: normalized.subjectOwnerLabel,
            subjectLabel: normalized.subjectLabel,
            readTokenTtlSeconds,
          },
          now,
        }),
      ]),
    )
    .pipe(
      Effect.as(undefined),
      Effect.catchTag('DatabaseError', (error) => Effect.succeed(error)),
    );
  return failure;
});

/**
 * Writes the fields of an edit that changed, with the revocation and audit event that go with them,
 * in one batch. Returns the workload rows it updated; an empty result means the workload was
 * deleted in the meantime.
 */
export const writeWorkloadUpdate = Effect.fnUntraced(function* (write: WorkloadUpdateWrite) {
  const { current, next, changes, revokesSessions, eventId, now, actor } = write;
  // Write only the fields that changed: a field this request did not supply
  // is never overwritten with the value read earlier. The guard aborts the
  // batch when any replaced field, or the authorization version for a
  // security-relevant one, does not match what the diff, the revocation and
  // the audit event were computed from.
  const changedKeys = WORKLOAD_FIELD_KEYS.filter((key) => key in changes);
  const guardsAuthority = changedKeys.some((key) => AUTHORITY_KEYS.has(key));
  const unchanged = Sql.and(
    sql`"workloads"."id" = ${current.id}`,
    guardsAuthority ? sql`"workloads"."auth_version" = ${current.authVersion}` : undefined,
    ...changedKeys.map((key): Fragment => sql`${Sql.column(key)} IS ${current[key]}`),
  );
  const [, updatedRows] = yield* (yield* Database)
    .query('workloads.updateBatch', (client) =>
      Sql.batch(client, [
        client`UPDATE "workloads" SET "auth_version" = ${-1}
WHERE ${Sql.and(sql`"workloads"."id" = ${current.id}`, sql`NOT (${unchanged})`)}`,
        Sql.rows(
          { id: workloads.fields.id },
          client`UPDATE "workloads" SET ${Sql.assignments({
            ...Object.fromEntries(changedKeys.map((key) => [key, next[key]])),
            updatedAt: now,
          })}
WHERE "workloads"."id" = ${current.id}
RETURNING "id"`,
        ),
        ...(revokesSessions ? [revokeWorkloadSessionsStatement(client, current.id, now)] : []),
        // A workload deleted since the read leaves the update with no row;
        // the audit row is then skipped too and the handler answers not found.
        workloadAuditStatementIfExists(client, {
          id: eventId,
          eventType: 'workload.update',
          actor: { userId: actor.id, label: actor.email },
          workload: { id: current.id, name: next.name, provider: current.provider },
          payload: { changes, sessionsRevoked: revokesSessions },
          now,
        }),
      ]),
    )
    .pipe(
      Effect.catchIf(isWorkloadGuardViolation, () =>
        Effect.fail(new WorkloadError({ reason: 'conflict', message: WORKLOAD_STALE_MESSAGE })),
      ),
      // Any other failed batch is a defect, as `db` makes it.
      Effect.catchTag('DatabaseError', Effect.die),
    );
  return updatedRows;
});

/**
 * The columns after the name, description, lifetime and label edits. Selectors are left alone here;
 * `claimFieldsFor` replaces them when claims are sent.
 */
export function nextWorkloadFields(current: StoredWorkload, data: WorkloadUpdateInput) {
  return {
    name: data.name ?? current.name,
    description: data.description === undefined ? current.description : data.description,
    readTokenTtlSeconds: data.readTokenTtlSeconds ?? current.readTokenTtlSeconds,
    claimsJson: current.claimsJson,
    subjectOwnerId: current.subjectOwnerId,
    subjectId: current.subjectId,
    subjectOwnerLabel:
      data.labels?.subjectOwnerLabel === undefined
        ? current.subjectOwnerLabel
        : data.labels.subjectOwnerLabel,
    subjectLabel:
      data.labels?.subjectLabel === undefined ? current.subjectLabel : data.labels.subjectLabel,
  };
}

/**
 * Normalizes new provider claims and resolves the identity they name. The stored ids are kept when
 * the repository is unchanged, so no provider lookup runs.
 */
export const claimFieldsFor = Effect.fnUntraced(function* (
  current: StoredWorkload,
  claims: unknown,
  next: Pick<WorkloadFields, 'subjectOwnerLabel' | 'subjectLabel'>,
) {
  const normalized = yield* normalizeWorkloadInput(current.provider, claims, {
    subjectOwnerLabel: next.subjectOwnerLabel,
    subjectLabel: next.subjectLabel,
  });
  const ids = repositoryUnchanged(current.provider, current.claimsJson, normalized.claims)
    ? { subjectOwnerId: current.subjectOwnerId, subjectId: current.subjectId }
    : yield* resolveWorkloadIdentity(normalized);
  return {
    claimsJson: normalized.claimsJson,
    subjectOwnerId: ids.subjectOwnerId,
    subjectId: ids.subjectId,
    subjectOwnerLabel: normalized.subjectOwnerLabel,
    subjectLabel: normalized.subjectLabel,
  };
});

/**
 * The columns whose value differs from the stored row, each with the before and after values the
 * audit event records. Selectors are recorded as parsed claims.
 */
export function changedFields(current: StoredWorkload, next: WorkloadFields) {
  const entries: Array<
    [
      WorkloadFieldKey,
      {
        before: ReturnType<typeof parseClaims> | StoredWorkload[WorkloadFieldKey];
        after: ReturnType<typeof parseClaims> | WorkloadFields[WorkloadFieldKey];
      },
    ]
  > = [];
  for (const key of WORKLOAD_FIELD_KEYS) {
    if (next[key] !== current[key]) {
      entries.push([
        key,
        {
          before: key === 'claimsJson' ? parseClaims(current.claimsJson) : current[key],
          after: key === 'claimsJson' ? parseClaims(next.claimsJson) : next[key],
        },
      ]);
    }
  }

  return Object.fromEntries(entries);
}

/**
 * Whether an update changes what identifies the workload: its selectors, or the immutable ids they
 * resolve to. Selectors are compared in canonical form.
 */
export function identityChangedBetween(current: StoredWorkload, next: WorkloadFields): boolean {
  return (
    canonicalStoredClaimsJson(current.provider, next.claimsJson) !==
      canonicalStoredClaimsJson(current.provider, current.claimsJson) ||
    next.subjectOwnerId !== current.subjectOwnerId ||
    next.subjectId !== current.subjectId
  );
}

import type { Fragment } from '@tarlane/db/sql';

import { db } from '@/server/runtime/db.server.ts';
import { auditLogs } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Schema } from 'effect';

import type { AuditEvent, AuditEventPage } from './model.ts';

import { redactAuditPayload } from './redaction.server.ts';

/**
 * Default number of audit events returned per page.
 */
export const AUDIT_PAGE_SIZE = 100;

/**
 * Largest audit page a caller may request.
 */
const AUDIT_MAX_PAGE_SIZE = 500;

/**
 * Request schema for loading a page of audit events.
 */
export const AuditEventsPageSchema = Schema.Struct({
  /**
   * Keyset pagination cursor referencing the last event seen on the previous page.
   */
  before: Schema.optional(
    Schema.Struct({
      /**
       * Creation timestamp of the cursor event in Unix seconds.
       */
      createdAt: Schema.Number.check(Schema.isInt()),

      /**
       * Unique id of the cursor event for tie-breaking equal timestamps.
       */
      id: Schema.String.check(Schema.isMinLength(1)),
    }),
  ),

  /**
   * Maximum number of audit events to return.
   */
  limit: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 1, maximum: AUDIT_MAX_PAGE_SIZE }),
  ).pipe(Schema.withDecodingDefaultType(Effect.succeed(AUDIT_PAGE_SIZE))),

  /**
   * Optional activity lane filter restricting events to a single subsystem.
   */
  lane: Schema.optional(Schema.Literals(['docker'])),
});

/**
 * Reads a newest-first audit page and redacts client details that a member viewer is not entitled
 * to see on other users' events. Payloads are redacted on read (`redactAuditPayload`), so rows
 * written before upstream credentials were redacted on write do not reach the browser with them.
 */
export const loadAuditEvents = Effect.fnUntraced(function* (
  viewer: { readonly id: string; readonly role?: string | undefined },
  options: {
    readonly before?: { readonly createdAt: number; readonly id: string } | undefined;
    readonly limit: number;
    readonly lane?: 'docker' | undefined;
  },
) {
  const rows = yield* listAuditRows(auditEventFilters(options), options.limit + 1);
  const viewerIsAdmin = viewer.role === 'admin';
  const events = rows.slice(0, options.limit).map((row): AuditEvent => {
    const canSeeClient =
      viewerIsAdmin || (row.actorUserId !== null && row.actorUserId === viewer.id);
    return {
      id: row.id,
      eventType: row.eventType,
      actorType: row.actorType,
      packageName: row.packageName,
      version: row.version,
      targetType: row.targetType,
      targetId: row.targetId,
      artifactKind: row.artifactKind,
      actor: row.actor,
      ipAddress: canSeeClient ? row.ipAddress : null,
      userAgent: canSeeClient ? row.userAgent : null,
      payloadJson: redactAuditPayload(row.eventType, row.payloadJson, viewerIsAdmin),
      createdAt: row.createdAt,
    };
  });
  return { events, hasMore: rows.length > options.limit } satisfies AuditEventPage;
});

/**
 * Returns the filters of one audit page: the keyset cursor and the lane. A missing filter is
 * undefined so `and` skips it.
 */
function auditEventFilters(options: {
  readonly before?: { readonly createdAt: number; readonly id: string } | undefined;
  readonly lane?: 'docker' | undefined;
}): Array<Fragment | undefined> {
  const before = options.before;
  return [
    before === undefined
      ? undefined
      : Sql.or(
          sql`"audit_logs"."created_at" < ${before.createdAt}`,
          Sql.and(
            sql`"audit_logs"."created_at" = ${before.createdAt}`,
            sql`"audit_logs"."id" < ${before.id}`,
          ),
        ),
    // Mirrors activityLane(): docker events by name prefix or artifact kind.
    options.lane === 'docker'
      ? Sql.or(
          sql`substr("audit_logs"."event_type", 1, 7) = 'docker.'`,
          sql`"audit_logs"."artifact_kind" = ${'docker_image'}`,
        )
      : undefined,
  ];
}

/**
 * Reads up to `limit` audit rows that match the filters, newest first.
 */
function listAuditRows(filters: ReadonlyArray<Fragment | undefined>, limit: number) {
  return db('auditLogs.listPage', (client) =>
    Sql.rows(
      {
        id: auditLogs.fields.id,
        eventType: auditLogs.fields.eventType,
        actorType: auditLogs.fields.actorType,
        actorUserId: auditLogs.fields.actorUserId,
        packageName: auditLogs.fields.artifactName,
        version: auditLogs.fields.artifactReference,
        targetType: auditLogs.fields.targetType,
        targetId: auditLogs.fields.targetId,
        artifactKind: auditLogs.fields.artifactKind,
        actor: auditLogs.fields.actorLabel,
        ipAddress: auditLogs.fields.ipAddress,
        userAgent: auditLogs.fields.userAgent,
        payloadJson: auditLogs.fields.payloadJson,
        createdAt: auditLogs.fields.createdAt,
      },
      client`SELECT "audit_logs"."id",
  "audit_logs"."event_type" AS "eventType",
  "audit_logs"."actor_type" AS "actorType",
  "audit_logs"."actor_user_id" AS "actorUserId",
  "audit_logs"."artifact_name" AS "packageName",
  "audit_logs"."artifact_reference" AS "version",
  "audit_logs"."target_type" AS "targetType",
  "audit_logs"."target_id" AS "targetId",
  "audit_logs"."artifact_kind" AS "artifactKind",
  "audit_logs"."actor_label" AS "actor",
  "audit_logs"."ip_address" AS "ipAddress",
  "audit_logs"."user_agent" AS "userAgent",
  "audit_logs"."payload_json" AS "payloadJson",
  "audit_logs"."created_at" AS "createdAt"
FROM "audit_logs"
WHERE ${Sql.and(...filters)}
ORDER BY "audit_logs"."created_at" DESC, "audit_logs"."id" DESC LIMIT ${limit}`,
    ),
  );
}

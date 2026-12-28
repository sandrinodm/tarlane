import type { Insert } from '@tarlane/db';
import type { DatabaseClient } from '@tarlane/db/d1';
import type { Fragment } from '@tarlane/db/sql';
import type { Schema } from 'effect';

import { Ids } from '@tarlane/crypto';
import { auditLogs } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import { sql } from '@tarlane/db/sql';
import { Context, Effect, Layer, Struct } from 'effect';
import { csv } from 'effect/sql/Statement';

import type { LoginProvider } from './users.service.ts';

import { prefixedId } from '../ids.server.ts';
import { nowSeconds } from '../utils.server.ts';

/**
 * JSON-compatible value allowed inside an audit payload, including nested optional objects.
 */
type AuditPayloadValue = Schema.Json | ReadonlyArray<AuditPayloadValue> | AuditPayload | undefined;

/**
 * JSON-compatible structured payload stored with an audit event.
 */
export interface AuditPayload {
  readonly [key: string]: AuditPayloadValue;
}

/**
 * Auth-related audit event names emitted by the dashboard.
 */
type AuthAuditEvent =
  | 'auth.login.success'
  | 'auth.login.failure'
  | 'auth.logout'
  | 'auth.logout.backchannel'
  | 'auth.logout.universal'
  | 'auth.identity.linked';

/**
 * Authenticated dashboard actor recorded on web management events.
 */
type Actor = {
  /**
   * Authenticated user id for dashboard actions, or null when unavailable.
   */
  userId: string | null;

  /**
   * Human-readable actor label stored with the audit event.
   */
  label: string;
};

/**
 * Fields of a sanitized auth audit-log event.
 */
export type AuthAuditInput = {
  /**
   * Event name.
   */
  eventType: AuthAuditEvent;

  /**
   * User who acted; anonymous when absent.
   */
  actorUserId?: string | null;

  /**
   * Human-readable actor label.
   */
  actorLabel?: string | null;

  /**
   * User the event is about.
   */
  targetUserId?: string | null;

  /**
   * Login provider involved.
   */
  provider?: LoginProvider;

  /**
   * Failure reason code.
   */
  reason?: string;

  /**
   * Linked identity id.
   */
  identityId?: string;

  /**
   * Client address.
   */
  ipAddress?: string | null;

  /**
   * Client user agent.
   */
  userAgent?: string | null;

  /**
   * Event time in Unix seconds.
   */
  now: number;
};

/**
 * Fields of an authenticated audit-log event.
 */
export type AuditInput = {
  /**
   * Explicit id; generated when absent.
   */
  id?: string;

  /**
   * Event name.
   */
  eventType: string;

  /**
   * Who acted.
   */
  actor: Actor;

  /**
   * Kind of the target.
   */
  targetType: string | null;

  /**
   * Identifier of the target.
   */
  targetId: string | null;

  /**
   * Kind of the registry artifact involved.
   */
  artifactKind?: string | null;

  /**
   * Name of the registry artifact involved.
   */
  artifactName?: string | null;

  /**
   * Version, tag or digest of the artifact.
   */
  artifactReference?: string | null;

  /**
   * Client address.
   */
  ipAddress?: string | null;

  /**
   * Client user agent.
   */
  userAgent?: string | null;

  /**
   * Structured details stored as JSON.
   */
  payload?: AuditPayload;

  /**
   * Event time in Unix seconds; the current time when absent.
   */
  now?: number;
};

/**
 * Audit log writer for dashboard actions and authentication events. A failed insert is a defect, so
 * callers see the driver error as they did before.
 */
export class AuditLogs extends Context.Service<
  AuditLogs,
  {
    /**
     * Writes an authenticated audit-log event and returns its id. `now` defaults to the current
     * time.
     */
    readonly write: (input: AuditInput) => Effect.Effect<string>;

    /**
     * Writes a sanitized auth audit-log event and returns its id.
     */
    readonly writeAuth: (input: AuthAuditInput) => Effect.Effect<string>;
  }
>()('@tarlane/web/AuditLogs') {
  /**
   * Audit logs over the dashboard database.
   */
  static readonly layer: Layer.Layer<AuditLogs, never, Database | Ids> = Layer.effect(
    AuditLogs,
    Effect.gen(function* () {
      const database = yield* Database;
      const ids = yield* Ids;

      return AuditLogs.of({
        write: Effect.fn('AuditLogs.write')(function* (input) {
          const id = input.id ?? (yield* prefixedId('evt').pipe(Effect.provideService(Ids, ids)));
          const now = input.now ?? (yield* nowSeconds);
          yield* database
            .query('auditLogs.insert', (db) => buildAuditStatement(db, { ...input, id, now }))
            .pipe(Effect.orDie);

          return id;
        }),
        writeAuth: Effect.fn('AuditLogs.writeAuth')(function* (input) {
          const id = yield* prefixedId('evt').pipe(Effect.provideService(Ids, ids));
          yield* database
            .query(
              'auditLogs.insertAuth',
              (db) =>
                db`INSERT INTO "audit_logs" ${db.insert({
                  id,
                  eventType: input.eventType,
                  actorType:
                    input.actorUserId === null || input.actorUserId === undefined
                      ? 'anonymous'
                      : 'user',
                  actorUserId: input.actorUserId ?? null,
                  actorTokenId: null,
                  actorLabel: input.actorLabel ?? null,
                  targetType:
                    input.targetUserId === null || input.targetUserId === undefined ? null : 'user',
                  targetId: input.targetUserId ?? null,
                  artifactKind: null,
                  artifactName: null,
                  artifactReference: null,
                  ipAddress: input.ipAddress ?? null,
                  userAgent: input.userAgent ?? null,
                  payloadJson: JSON.stringify(safeAuthPayload(input)),
                  createdAt: input.now,
                })}`,
            )
            .pipe(Effect.orDie);

          return id;
        }),
      });
    }),
  );
}

/**
 * Builds the statement that records an authenticated audit-log event, for a batch that must commit
 * the event together with the change it describes.
 *
 * With `onlyWhere`, the row is inserted only while that condition holds when the statement runs.
 */
export function buildAuditStatement(
  db: DatabaseClient,
  input: AuditInput & { id: string; now: number },
  onlyWhere?: Fragment,
) {
  const row = {
    id: input.id,
    eventType: input.eventType,
    actorType: 'user',
    actorUserId: input.actor.userId,
    actorTokenId: null,
    actorLabel: input.actor.label,
    targetType: input.targetType,
    targetId: input.targetId,
    artifactKind: input.artifactKind ?? null,
    artifactName: input.artifactName ?? null,
    artifactReference: input.artifactReference ?? null,
    ipAddress: input.ipAddress ?? null,
    userAgent: input.userAgent ?? null,
    payloadJson: JSON.stringify(input.payload ?? {}),
    createdAt: input.now,
  } satisfies Insert<typeof auditLogs>;
  return onlyWhere === undefined
    ? db`INSERT INTO "audit_logs" ${db.insert(row)}`
    : insertAuditRowWhere(db, row, onlyWhere);
}

/**
 * Builds the batch statement that records a logout initiated by an identity provider. The actor is
 * the provider itself, recorded as a system actor.
 *
 * With `onlyWhere`, the row is inserted only while that condition holds when the statement runs, so
 * a batch can skip the audit event of a request that lost a race.
 */
export function buildProviderLogoutAuditStatement(
  db: DatabaseClient,
  input: {
    id: string;
    eventType: 'auth.logout.backchannel' | 'auth.logout.universal';
    provider: 'auth0' | 'okta';
    targetUserId: string | null;
    payload: AuditPayload;
    now: number;
  },
  onlyWhere?: Fragment,
) {
  const row = {
    id: input.id,
    eventType: input.eventType,
    actorType: 'system',
    actorUserId: null,
    actorTokenId: null,
    actorLabel: input.provider,
    targetType: input.targetUserId === null ? null : 'user',
    targetId: input.targetUserId,
    artifactKind: null,
    artifactName: null,
    artifactReference: null,
    ipAddress: null,
    userAgent: null,
    payloadJson: JSON.stringify({ provider: input.provider, ...input.payload }),
    createdAt: input.now,
  } satisfies Insert<typeof auditLogs>;
  return onlyWhere === undefined
    ? db`INSERT INTO "audit_logs" ${db.insert(row)}`
    : insertAuditRowWhere(db, row, onlyWhere);
}

/**
 * Sanitized auth audit-log payload fields without secrets or undefined entries.
 */
type SafeAuthPayload = {
  /**
   * Login provider involved, when present.
   */
  provider?: LoginProvider;

  /**
   * Failure reason code, when present.
   */
  reason?: string;

  /**
   * Linked identity identifier, when present.
   */
  identityId?: string;
};

/**
 * Builds a safe JSON payload without secrets or undefined fields.
 */
function safeAuthPayload(input: SafeAuthPayload): SafeAuthPayload {
  const payload: SafeAuthPayload = {};
  if (input.provider !== undefined) {
    payload.provider = input.provider;
  }

  if (input.reason !== undefined) {
    payload.reason = input.reason;
  }

  if (input.identityId !== undefined) {
    payload.identityId = input.identityId;
  }

  return payload;
}

/**
 * Builds a batch statement that inserts an audit row only while no user with the given id exists.
 *
 * Queue it after the statement that deletes the user, in the same batch, so the row is written only
 * when that delete actually removed the user.
 */
export function insertAuditRowUnlessUserExists(
  db: DatabaseClient,
  row: Insert<typeof auditLogs>,
  userId: string,
) {
  return insertAuditRowWhere(db, row, sql`not exists (select 1 from users where id = ${userId})`);
}

/**
 * Builds a batch statement that inserts an audit row only while `condition` holds when the
 * statement runs: `insert into audit_logs (...) select ... where`.
 *
 * Bind the row in table order, filling in database defaults for omitted values.
 */
export function insertAuditRowWhere(
  db: DatabaseClient,
  row: Insert<typeof auditLogs>,
  condition: Fragment,
) {
  const values = Struct.keys(auditLogs.fields).map((key) => {
    if (key === 'createdAt' && row.createdAt === undefined) {
      return sql`unixepoch()`;
    }

    const value = row[key];
    const fallback = key === 'actorType' ? 'system' : null;
    if (key === 'payloadJson') {
      return sql`${value ?? '{}'}`;
    }

    return sql`${value ?? fallback}`;
  });
  return db`INSERT INTO "audit_logs" ("id", "event_type", "actor_type", "actor_user_id", "actor_token_id", "actor_token_kind", "actor_token_ref", "actor_label", "target_type", "target_id", "artifact_kind", "artifact_name", "artifact_reference", "ip_address", "user_agent", "payload_json", "created_at")
${sql`select ${csv(values)} where ${condition}`}`;
}

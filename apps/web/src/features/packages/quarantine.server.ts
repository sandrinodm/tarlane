import { db } from '@/server/runtime/db.server.ts';
import { auditLogs } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { ObjectStorage } from '@tarlane/storage';
import { Effect, Option, Schema } from 'effect';

/**
 * Decoder for stored JSON objects in manifest and audit payload columns.
 */
const decodeJsonObject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));

/**
 * Result of moving objects into quarantine: the quarantine keys written and the objects that could
 * not be moved.
 */
type QuarantineOutcome = {
  /**
   * Quarantine keys of the objects moved by this call.
   */
  quarantined: Array<string>;

  /**
   * Objects whose move failed, with the reason.
   */
  failed: Array<{ r2Key: string; reason: string }>;
};

/**
 * Moves package version R2 objects into a quarantine prefix, one key at a time.
 *
 * Each move is idempotent: the object is copied to a key derived from the event id and then
 * deleted. An object that is already gone counts as moved when its quarantine key exists (another
 * run moved it) and is skipped otherwise, so running the same list again after a partial failure
 * finishes the rest and reports every quarantine key. Every key is attempted; a failure is logged
 * and returned (with the storage operation, not the driver message) instead of stopping.
 */
export const quarantineR2Keys = Effect.fnUntraced(function* (
  eventId: string,
  r2Keys: ReadonlyArray<string>,
) {
  const storage = yield* ObjectStorage;
  const outcome: QuarantineOutcome = { quarantined: [], failed: [] };
  for (const r2Key of r2Keys) {
    const failure = yield* Effect.gen(function* () {
      const quarantineKey = `quarantine/${eventId}/${r2Key}`;
      const object = yield* storage.get(r2Key);
      if (object === null) {
        // Gone already: moved by an earlier or concurrent run whose record may not show it.
        // Nothing is left to move either way, so a failed lookup only leaves the key unlisted.
        const moved = yield* storage.head(quarantineKey).pipe(Effect.orElseSucceed(() => null));
        if (moved !== null) {
          outcome.quarantined.push(quarantineKey);
        }

        return;
      }

      yield* storage.put(
        quarantineKey,
        object.body,
        object.httpMetadata === undefined ? undefined : { httpMetadata: object.httpMetadata },
      );
      yield* storage.delete(r2Key);
      outcome.quarantined.push(quarantineKey);
    }).pipe(Effect.match({ onSuccess: () => undefined, onFailure: (error) => error }));
    if (failure !== undefined) {
      // The storage operation only: a driver message is not for the audit row members read, nor
      // for logs.
      const reason = `ObjectStorage.${failure.operation}`;
      outcome.failed.push({ r2Key, reason });
      yield* Effect.logWarning('R2 object quarantine failed during package yank').pipe(
        Effect.annotateLogs({
          event: 'npm.package.yank.quarantine_failed',
          eventId,
          r2Key,
          operation: reason,
        }),
      );
    }
  }

  return outcome;
});

/**
 * A yank whose metadata change is committed but whose R2 objects are not all in quarantine yet; its
 * audit row is the durable record.
 */
export type PendingYank = {
  /**
   * Audit event id; the quarantine keys are derived from it.
   */
  eventId: string;

  /**
   * Versions the yank covered.
   */
  yankedVersions: Array<string>;

  /**
   * Objects that still have to be moved.
   */
  r2Keys: Array<string>;

  /**
   * Quarantine keys written so far.
   */
  quarantinedR2Keys: Array<string>;

  /**
   * The yank reason, kept when the record is updated.
   */
  reason: string;
};

/**
 * Marker in the yank audit payload for a yank with quarantine still to do.
 */
export const QUARANTINE_PENDING = 'pending';

/**
 * Marker in the yank audit payload once every object is in quarantine.
 */
export const QUARANTINE_COMPLETE = 'complete';

/**
 * Loads the yanks of a package whose quarantine has not completed, oldest first. When `version` is
 * given only yanks covering that version count.
 */
export const loadPendingYanks = Effect.fnUntraced(function* (
  packageName: string,
  version: string | null,
) {
  const rows = yield* db('auditLogs.listPendingYanks', (client) =>
    Sql.rows(
      { id: auditLogs.fields.id, payloadJson: auditLogs.fields.payloadJson },
      client`SELECT "audit_logs"."id", "audit_logs"."payload_json" AS "payloadJson"
FROM "audit_logs"
WHERE (("audit_logs"."event_type" = ${'npm.package.yank'}) AND ("audit_logs"."artifact_name" = ${packageName}) AND (json_extract("audit_logs"."payload_json", '$.quarantine') = ${QUARANTINE_PENDING}))
ORDER BY "audit_logs"."created_at" ASC, "audit_logs"."id" ASC`,
    ),
  );
  const pending: Array<PendingYank> = [];
  for (const row of rows) {
    const parsed = decodeJsonObject(row.payloadJson);
    if (Option.isNone(parsed)) {
      continue;
    }

    const payload = parsed.value;
    const yankedVersions = stringList(payload.yankedVersions);
    if (version !== null && !yankedVersions.includes(version)) {
      continue;
    }

    pending.push({
      eventId: row.id,
      yankedVersions,
      r2Keys: stringList(payload.r2Keys),
      quarantinedR2Keys: stringList(payload.quarantinedR2Keys),
      reason: typeof payload.reason === 'string' ? payload.reason : '',
    });
  }

  return pending;
});

/**
 * Keeps only the string entries of a stored JSON list.
 */
function stringList(value: Schema.Json | undefined): Array<string> {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

import type { auditLogs, Insert } from '@tarlane/db';
import type { WorkloadIdentityKey, WorkloadProviderId } from '@tarlane/trusted-publishing';

import { Database } from '@tarlane/db/d1';
import { Effect, Schema } from 'effect';

import { hashOidcSubject } from './subjects.ts';

/**
 * Length of a rejection sampling window in seconds.
 */
const REJECTION_WINDOW_SECONDS = 60 * 60;

/**
 * Encodes a tuple of nullable JSON key parts into a stable string for rejection hashing.
 */
const encodeRejectionKey = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.NullOr(Schema.Union([Schema.String, Schema.Number])))),
);

/**
 * Stores the first rejection of each kind per verified workload identity in each window. Distinct
 * JWTs, refs, target packages and replay attempts share a sample. Tokens missing the provider's
 * immutable identity share a provider-wide sample. Persistence faults remain separate events for
 * operational diagnosis.
 */
export const persistOidcRejection = Effect.fn('persistOidcRejection')(function* (
  row: Insert<typeof auditLogs>,
  event: {
    provider: WorkloadProviderId | null;
    identity: WorkloadIdentityKey | null;
    reason?: string;
    now: number;
  },
) {
  const database = yield* Database;
  if (event.reason === 'internal_error') {
    yield* database.query(
      'auditLogs.insertOidcExchangeError',
      (db) => db`INSERT INTO "audit_logs" ${db.insert(row)}`,
    );
    return;
  }

  const window = Math.floor(event.now / REJECTION_WINDOW_SECONDS);
  const key = encodeRejectionKey([
    row.eventType,
    event.provider,
    event.identity?.subjectOwnerId ?? null,
    event.identity?.subjectId ?? null,
    event.reason ?? null,
    window,
  ]);
  const hash = yield* hashOidcSubject(key);
  yield* database.query(
    'auditLogs.insertOidcRejection',
    (db) =>
      db`INSERT INTO "audit_logs" ${db.insert({ ...row, id: `oidc_rejection:${hash}` })}
ON CONFLICT ("id") DO NOTHING`,
  );
});

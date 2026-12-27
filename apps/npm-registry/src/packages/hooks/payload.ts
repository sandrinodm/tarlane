import { Ids } from '@tarlane/crypto';
import { packages } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { ObjectStorage, StorageError } from '@tarlane/storage';
import { Effect, Schema } from 'effect';

import type { JsonRecord } from '../../runtime/json.ts';
import type { HookRow } from './model.ts';

import { isJsonRecord, parseJsonRecord } from '../../runtime/json.ts';
import { endpointOrigin } from './contract.ts';

/**
 * R2 prefix of stored delivery bodies, one object per pending delivery.
 */
export const HOOK_PAYLOAD_PREFIX = 'hook-deliveries/';

/**
 * Largest serialized packument or delivery body allowed for webhook dispatch and retry storage.
 */
export const MAX_PAYLOAD_BYTES = 1024 * 1024;

/**
 * Shared UTF-8 encoder for measuring serialized hook payload byte sizes.
 */
const UTF8_ENCODER = new TextEncoder();

/**
 * Measures the UTF-8 byte length of a serialized JSON string.
 */
export function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

/**
 * Encoder serializing JSON payloads without calling global `JSON.stringify` in Effect code.
 */
export const encodeHookJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * Package visibility used to authorize deliveries.
 */
export const packageSummary = Effect.fnUntraced(function* (packageName: string) {
  const database = yield* Database;
  const row = yield* database.query('hooks.packageSummary', (db) =>
    Sql.first(
      { visibility: packages.fields.visibility },
      db`SELECT "npm_packages"."visibility"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageName}`,
    ),
  );
  return row === undefined ? null : { visibility: row.visibility };
});

/**
 * Shrinks large webhook packuments to fit within {@link MAX_PAYLOAD_BYTES}: first by dropping
 * README fields, then by dropping version manifests, and finally falling back to `null`.
 */
export function compactHookPayload(body: JsonRecord): JsonRecord | null {
  if (utf8ByteLength(encodeHookJson(body)) <= MAX_PAYLOAD_BYTES) {
    return body;
  }

  const stripped = withoutReadmes(body);
  if (utf8ByteLength(encodeHookJson(stripped)) <= MAX_PAYLOAD_BYTES) {
    return stripped;
  }

  const summary = withoutVersions(stripped);
  if (utf8ByteLength(encodeHookJson(summary)) <= MAX_PAYLOAD_BYTES) {
    return summary;
  }

  return null;
}

/**
 * Copies a packument without its `versions` map to produce a bounded summary.
 */
function withoutVersions(packument: JsonRecord): JsonRecord {
  return Object.fromEntries(Object.entries(packument).filter(([key]) => key !== 'versions'));
}

/**
 * Copies a packument without top-level and per-version README fields.
 */
function withoutReadmes(packument: JsonRecord): JsonRecord {
  const entries: Array<[string, Schema.Json]> = [];
  for (const [key, value] of Object.entries(packument)) {
    if (key === 'readme') {
      continue;
    }

    if (key === 'versions' && isJsonRecord(value)) {
      entries.push([
        'versions',
        Object.fromEntries(
          Object.entries(value).map(([version, manifest]): [string, Schema.Json] => {
            if (!isJsonRecord(manifest)) {
              return [version, manifest];
            }

            return [
              version,
              Object.fromEntries(Object.entries(manifest).filter(([field]) => field !== 'readme')),
            ];
          }),
        ),
      ]);
      continue;
    }

    entries.push([key, value]);
  }

  return Object.fromEntries(entries);
}

/**
 * Parses the npm `change` keys stored with a change row.
 */
export function parseChangeKeys(changeJson: string | null): JsonRecord {
  return parseJsonRecord(changeJson) ?? {};
}

/**
 * Stores a delivery body in R2 under a key of its own and returns the key, or null after logging
 * when it cannot be stored.
 */
export const storePayload = Effect.fnUntraced(function* (
  hook: HookRow,
  deliveryId: string,
  body: string,
) {
  if (utf8ByteLength(body) > MAX_PAYLOAD_BYTES) {
    yield* logRetryUnavailable(hook, 'payload_too_large');
    return null;
  }

  const storage = yield* ObjectStorage;
  const ids = yield* Ids;
  const key = `${HOOK_PAYLOAD_PREFIX}${encodeURIComponent(deliveryId)}/${yield* ids.uuid}`;
  return yield* storage.put(key, body).pipe(
    Effect.as<string | null>(key),
    Effect.catch(() => logRetryUnavailable(hook, 'payload_store_failed').pipe(Effect.as(null))),
  );
});

/**
 * Logs a delivery that goes out once without retry state.
 */
export function logRetryUnavailable(hook: HookRow, reason: string): Effect.Effect<void> {
  return Effect.logWarning('npm hook delivery has no retry state; it is attempted once').pipe(
    Effect.annotateLogs({
      event: 'npm.hook.retry_unavailable',
      hookId: hook.id,
      origin: endpointOrigin(hook.endpoint),
      reason,
    }),
  );
}

/**
 * Reads a stored delivery body within {@link MAX_PAYLOAD_BYTES}, or returns null when it is gone or
 * exceeds the cap.
 */
export const readPayload = Effect.fnUntraced(function* (key: string) {
  const storage = yield* ObjectStorage;
  const stored = yield* storage.get(key);
  if (stored === null) {
    return null;
  }

  if (stored.size > MAX_PAYLOAD_BYTES) {
    yield* Effect.tryPromise({
      try: () => stored.body.cancel(),
      catch: () => undefined,
    }).pipe(Effect.ignore);
    return null;
  }

  const text = yield* Effect.tryPromise({
    try: () => stored.text(),
    catch: (cause) => new StorageError({ operation: 'getText', key, cause }),
  });
  return utf8ByteLength(text) > MAX_PAYLOAD_BYTES ? null : text;
});

/**
 * Deletes stored delivery bodies, best effort; the cleanup sweep removes any left behind.
 */
export function discardPayloads(
  keys: ReadonlyArray<string>,
): Effect.Effect<void, never, ObjectStorage> {
  return keys.length === 0
    ? Effect.void
    : ObjectStorage.use((storage) => storage.deleteQuietly(keys));
}

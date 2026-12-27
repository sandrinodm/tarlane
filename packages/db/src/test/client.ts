import type { D1Database } from '@cloudflare/workers-types';

import { D1Client } from '@effect/sql-d1';
import { Effect } from 'effect';
import * as Reactivity from 'effect/reactivity/Reactivity';
import { isSqlError } from 'effect/sql/SqlError';

import { columnName } from '../sql.ts';

/**
 * Stateless client for test-owned bindings. SQLite fixtures close their own handles.
 */
export function testClient(db: D1Database) {
  return Effect.runSync(
    Effect.scoped(
      D1Client.make({
        db,
        transformQueryNames: columnName,
        prepareCacheSize: 0,
      }),
    ).pipe(Effect.provide(Reactivity.layer)),
  );
}

/**
 * Execute an assertion or fixture statement at the test boundary and retain the SQLite cause so
 * constraint assertions can check the original message.
 */
export function runSql<A, E>(query: Effect.Effect<A, E>) {
  return Effect.runPromise(
    Effect.mapError(query, (error) =>
      isSqlError(error) && error.reason.cause instanceof Error ? error.reason.cause : error,
    ),
  );
}

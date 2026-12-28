import type { DatabaseClient } from '@tarlane/db/d1';
import type { QueryError } from '@tarlane/db/sql';

import { Database } from '@tarlane/db/d1';
import { Effect } from 'effect';

/**
 * Runs one Effect SQL query or batch against the dashboard database. A failed query is a defect, so
 * the request boundary logs its reference and returns a generic error.
 *
 * `operation` is a `<table>.<verb>` label such as `publishAttempts.listStale`; it names the span
 * and the error.
 */
export const db = <A>(
  operation: string,
  run: (client: DatabaseClient) => Effect.Effect<A, QueryError>,
): Effect.Effect<A, never, Database> =>
  Database.use((database) => database.query(operation, run)).pipe(Effect.orDie);

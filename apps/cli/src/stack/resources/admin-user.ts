import * as Cloudflare from '@alchemy.run/cloudflare';
import { generatePrefixedId } from '@tarlane/db';
import { Action } from 'alchemy';
import { Effect } from 'effect';

/**
 * Creates the first dashboard user when the registry database has none.
 *
 * Runs at deploy time (and under `pnpm dev` against the local simulator) whenever the configured
 * admin email changes. Existing users are never modified, so rerunning against a populated database
 * is a no-op.
 */
export function seedAdminUser(database: Cloudflare.D1.Database, email: string) {
  return Action(
    'SeedAdminUser',
    Effect.gen(function* () {
      const db = yield* Cloudflare.D1.QueryDatabase(database);
      return Effect.fnUntraced(function* (input: { email: string }) {
        const existing = yield* db
          .prepare('SELECT COUNT(*) AS count FROM users')
          .first<{ count: number }>();
        if ((existing?.count ?? 0) > 0) {
          yield* Effect.logInfo('Dashboard users already exist; skipping admin seed.');
          return { created: false };
        }

        yield* db
          .prepare(
            'INSERT INTO users (id, email, role, display_name, created_at, updated_at) ' +
              "SELECT ?, ?, 'admin', NULL, unixepoch(), unixepoch() WHERE NOT EXISTS (SELECT 1 FROM users)",
          )
          .bind(generatePrefixedId('usr'), input.email)
          .run();
        yield* Effect.logInfo('Finished dashboard administrator bootstrap.');
        return { created: true };
      });
    }).pipe(Effect.provide(Cloudflare.D1.QueryDatabaseLocal)),
  )({ email });
}

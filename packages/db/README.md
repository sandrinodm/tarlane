# @tarlane/db

The D1 schema for all three Workers: [SQL migrations](src/migrations), typed
[row schemas](src/schemas) and the [Database service](src/d1.ts) that runs queries.

## Querying D1

The Worker layer in `@tarlane/db/d1` binds `@effect/sql-d1` to `DB`. Inside a
request, use the tagged SQL client from `Database.query`. Values are bound
parameters. Decode aliased projections with `Sql.first` or `Sql.rows`.

```ts
import { users } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { Effect } from 'effect';

export const userById = Effect.fn('Users.byId')(function* (id: string) {
  const database = yield* Database;
  return yield* database.query('users.byId', (db) =>
    Sql.first(
      { id: users.fields.id, displayName: users.fields.displayName },
      db`SELECT id, display_name AS "displayName" FROM users WHERE id = ${id}`,
    ),
  );
});
```

- `Sql.readFirst(users, statement)` and `Sql.readRows(users, statement)` read
  complete rows and map column names to schema fields.
- `Sql.batch` runs dependent statements together, and D1 rolls them back if one
  fails. Results are decoded afterwards, so a precondition that must abort a
  write belongs in the SQL.
- [`Sql.chunk(ids)`](src/sql.ts) splits long `IN` lists into groups of 90, which
  leaves ten of D1's 100 parameters for other values. For rows with several
  values, pass a row budget: `Sql.chunk(rows, Sql.rowsPerStatement(3, 1))` fits
  33 rows of three values plus one fixed value.

## Find a table

| Schema                                                | Physical table         | Used for                                      |
| ----------------------------------------------------- | ---------------------- | --------------------------------------------- |
| [packages](src/schemas/npm/packages)                  | `npm_packages`         | Package identity and visibility               |
| [packageVersions](src/schemas/npm/package-versions)   | `npm_package_versions` | Version metadata and artifact locations       |
| [npmWorkloadGrants](src/schemas/npm/workload-grants)  | `npm_workload_grants`  | Workload access to packages and organizations |
| [dockerRepositories](src/schemas/docker/repositories) | `docker_repositories`  | Repository identity                           |
| [dockerTags](src/schemas/docker/tags)                 | `docker_tags`          | Tag to manifest mappings                      |
| [auditLogs](src/schemas/audit-logs)                   | `audit_logs`           | Actions across both registries                |

These are the main tables. The [schemas entry point](src/schemas/index.ts) exports
the rest. Import them from `@tarlane/db`, or from a subpath that mirrors the
folder, such as `@tarlane/db/schemas/npm/workload-grants`.

When querying audit records, use `actorTokenKind` and `actorTokenRef` to
identify credentials across registries. The `actor_token_id` foreign key
points to npm tokens.

## Generated IDs

[`generateId()`](src/ids.ts) returns 21 alphanumeric characters, and
`generatePrefixedId('evt')` puts `evt_` in front. For UUIDs and random bytes, use
the [Ids service](../crypto/README.md).

## Add a migration

1. Add a `YYYYMMDDhhmmss_description.sql` file to [src/migrations](src/migrations).
   Never change a deployed file. [CI](../../.github/workflows/ci.yml) checks this
   against the base branch.
2. Update the matching [row schemas](src/schemas), and test defaults, constraints
   and cascades next to the table. When a change rewrites data, also test the
   migration against existing rows.
3. Run the schema tests and the workspace checks:

```sh
pnpm --filter @tarlane/db test run
pnpm -w run verify
```

[Alchemy](../../apps/cli/src/stack/stack.ts) applies pending files on local startup and on
deployment.

## Test with a database

`layerTestDatabase` from [`@tarlane/db/test/database`](src/test/database.ts) provides
`Database` on SQLite with every migration applied. `TestDatabaseRef` exposes the
SQLite handle and the statements the test ran. It works only in Node, not in Workers.
It supports `Database.query` and `Database.client`. A call to `Database.d1` fails, so
test raw D1 statements in the Workers pool. Like D1, it refuses a statement that binds
more than 100 values.

import type { applyD1Migrations } from 'cloudflare:test';

import { env } from 'cloudflare:workers';
import { Schema } from 'effect';

import type { Env } from '../env.ts';

/**
 * Migration entries passed to `applyD1Migrations` in Worker tests.
 */
type TestMigrations = Parameters<typeof applyD1Migrations>[1];

/**
 * Worker test environment with the migrations binding decoded from `cloudflare:workers`.
 */
type TestEnv = typeof env &
  Env & {
    /**
     * D1 migration scripts bound by `vitest.config.ts`.
     */
    TEST_MIGRATIONS: TestMigrations;
  };

/**
 * Schema matching one D1 migration entry injected by `vitest.config.ts`.
 */
const TestMigrationEntrySchema = Schema.Struct({
  /**
   * Migration filename.
   */
  name: Schema.String,

  /**
   * SQL statements belonging to the migration.
   */
  queries: Schema.Array(Schema.String),
});

/**
 * Bindings required by registry fixtures and the D1 migration runner.
 */
const TestBindings = Schema.Struct({
  /**
   * Local D1 database.
   */
  DB: Schema.ObjectKeyword,

  /**
   * Local R2 storage.
   */
  BUCKET: Schema.ObjectKeyword,

  /**
   * Base URL for registry requests and tarball links.
   */
  NPM_REGISTRY_PUBLIC_URL: Schema.NonEmptyString,

  /**
   * Ordered migration entries to apply before test suites run.
   */
  TEST_MIGRATIONS: Schema.Array(TestMigrationEntrySchema),
});

/**
 * Keep the original Worker bindings and give the migration runner mutable query lists.
 */
function buildTestEnv(): TestEnv {
  const bindings = Schema.decodeUnknownSync(TestBindings)(env);
  return {
    ...env,
    TEST_MIGRATIONS: bindings.TEST_MIGRATIONS.map((migration) => ({
      name: migration.name,
      queries: [...migration.queries],
    })),
  };
}

/**
 * Worker test bindings paired with the validated D1 migrations list.
 */
export const testEnv: TestEnv = buildTestEnv();

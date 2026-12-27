import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';

import type * as schema from '../schemas/index.ts';

import { generatePrefixedId } from '../ids.ts';
import { runSql } from './client.ts';
import { sqliteClient } from './sqlite.ts';
export { makeSqliteD1Adapter } from './sqlite.ts';

/**
 * Node SQLite database handle used by db schema tests.
 */
export type SchemaTestDatabase = DatabaseSync;

/**
 * Effect SQL database used by db schema tests.
 */
export type SchemaTestClient = ReturnType<typeof sqliteClient>;

/**
 * Directory containing the SQL migrations used by registry database migrations.
 */
const migrationsUrl = new URL('../migrations/', import.meta.url);

/**
 * Filesystem path for reading migration filenames in deterministic order.
 */
const migrationsDir = fileURLToPath(migrationsUrl);

let testDb: SchemaTestDatabase | null = null;
let client: SchemaTestClient | null = null;

/**
 * Applies the real SQL migrations to a fresh in-memory SQLite database.
 */
export function applySchemaMigrations() {
  testDb?.close();
  testDb = createMigratedSqliteDatabase();
  client = sqliteClient(testDb);
}

/**
 * Creates an in-memory SQLite database with the real SQL migrations applied.
 */
export function createMigratedSqliteDatabase() {
  const sqliteDb = new DatabaseSync(':memory:');
  sqliteDb.exec('PRAGMA foreign_keys = ON');
  applySqlMigrations(sqliteDb);
  sqliteDb.exec('PRAGMA foreign_keys = ON');
  return sqliteDb;
}

/**
 * Builds a unique value for primary keys and other constrained test data.
 */
export function uniqueName(prefix: string) {
  return `${prefix}-${crypto.randomUUID()}`;
}

/**
 * Returns the active Effect SQL database or fails if migrations were not run.
 */
export function db() {
  if (client === null) {
    throw new Error('Schema test database has not been initialized');
  }

  return client;
}

/**
 * Inserts a minimal dashboard user row and returns its identity values.
 */
export async function seedUser(
  options: { id?: string; email?: string; displayName?: string | null } = {},
) {
  const id = options.id ?? uniqueName('schema-user');
  const email = options.email ?? `${id}@example.com`;
  await runSql(
    db()`INSERT INTO "users" ${db().insert({
      id,
      email,
      displayName: options.displayName ?? null,
    })}`,
  );

  return {
    id,
    email,
    displayName: options.displayName ?? null,
  };
}

/**
 * Inserts a minimal npm organization row and returns its identity values.
 */
export async function seedOrganization(
  options: {
    id?: string;
    slug?: string;
    scope?: string;
    displayName?: string;
    description?: string | null;
    status?: 'active' | 'archived';
  } = {},
) {
  const slug = options.slug ?? uniqueName('schema-org').replaceAll('-', '').toLowerCase();
  const id = options.id ?? `org_${crypto.randomUUID().replaceAll('-', '').slice(0, 21)}`;
  const scope = options.scope ?? `@${slug}`;
  const displayName = options.displayName ?? slug;
  await runSql(
    db()`INSERT INTO "npm_organizations" ${db().insert({
      id,
      slug,
      scope,
      displayName,
      description: options.description ?? null,
      status: options.status ?? 'active',
    })}`,
  );

  return {
    id,
    slug,
    scope,
    displayName,
    description: options.description ?? null,
    status: options.status ?? 'active',
  };
}

/**
 * Inserts a minimal package row and returns its generated identity values.
 */
export async function seedPackage(
  options: {
    name?: string;
    normalizedName?: string;
    scope?: string | null;
    visibility?: 'public' | 'private';
    organizationId?: string | null;
  } = {},
) {
  const name = options.name ?? uniqueName('schema-package');
  const normalizedName = options.normalizedName ?? name.toLowerCase();
  const scope = options.scope ?? (name.startsWith('@') ? (name.split('/')[0] ?? null) : null);
  const visibility = options.visibility ?? 'private';
  await runSql(
    db()`INSERT INTO "npm_packages" ${db().insert({
      name,
      normalizedName,
      scope,
      visibility,
      organizationId: options.organizationId ?? null,
    })}`,
  );

  return {
    name,
    normalizedName,
    scope,
    visibility,
    organizationId: options.organizationId ?? null,
  };
}

/**
 * Inserts a minimal token row suitable for foreign-key tests.
 */
export async function seedToken(
  options: {
    id?: string;
    name?: string;
    kind?: 'admin' | 'automation' | 'oidc_session';
    expiresAt?: number | null;
    ownerUserId?: string;
  } = {},
) {
  const id = options.id ?? uniqueName('schema-token');
  const ownerUserId = options.ownerUserId ?? (await seedUser()).id;
  const tokenName = options.name ?? id;
  const tokenPrefix = `prefix-${id}`;
  const tokenHash = `hash-${id}`;
  const tokenMask = `mask-${id}`;
  await runSql(
    db()`INSERT INTO "npm_tokens" ${db().insert({
      id,
      name: tokenName,
      tokenPrefix,
      tokenHash,
      tokenMask,
      ownerUserId,
      kind: options.kind ?? 'automation',
      expiresAt: options.expiresAt ?? null,
    })}`,
  );

  return { id, name: tokenName, tokenPrefix, tokenHash, tokenMask };
}

/**
 * Inserts a package version with valid manifest JSON parents.
 */
export async function seedPackageVersion(
  options: {
    packageName?: string;
    version?: string;
    status?: 'publishing' | 'active' | 'failed' | 'yanked';
    publishedByTokenId?: string | null;
    publishAttemptId?: string | null;
  } = {},
) {
  const packageName = options.packageName ?? (await seedPackage()).name;
  const version = options.version ?? `1.0.0-${crypto.randomUUID()}`;
  const manifestJson = JSON.stringify({
    name: packageName,
    version,
    dist: {
      tarball: `https://registry.example/${encodeURIComponent(packageName)}/-/${encodeURIComponent(`${version}.tgz`)}`,
      shasum: '0000000000000000000000000000000000000000',
      integrity: 'sha512-test',
    },
  });
  const abbreviatedManifestJson = JSON.stringify({
    name: packageName,
    version,
    dist: {
      tarball: `https://registry.example/${encodeURIComponent(packageName)}/-/${encodeURIComponent(`${version}.tgz`)}`,
      integrity: 'sha512-test',
    },
  });
  await runSql(
    db()`INSERT INTO "npm_package_versions" ${db().insert({
      packageName,
      version,
      status: options.status ?? 'publishing',
      manifestJson,
      abbreviatedManifestJson,
      publishedByTokenId: options.publishedByTokenId ?? null,
      publishAttemptId: options.publishAttemptId ?? null,
      activatedAt: options.status === 'active' ? Math.floor(Date.now() / 1000) : null,
    })}`,
  );

  return { packageName, version };
}

/**
 * Inserts a workload row for grant, session, and cascade tests.
 */
export async function seedWorkload(
  options: {
    /**
     * Workload id; defaults to a generated `wl_` id.
     */
    id?: string;

    /**
     * Display name.
     */
    name?: string;

    /**
     * OIDC provider.
     */
    provider?: schema.WorkloadProvider;

    /**
     * Provider selectors as JSON; defaults to a unique GitHub repository.
     */
    claimsJson?: string;

    /**
     * Immutable owner id.
     */
    subjectOwnerId?: string;

    /**
     * Immutable subject id; defaults to a unique value.
     */
    subjectId?: string;

    /**
     * OIDC audience.
     */
    audience?: string;

    /**
     * Read token lifetime in seconds.
     */
    readTokenTtlSeconds?: number;

    /**
     * Whether the workload can match exchanges.
     */
    enabled?: boolean;

    /**
     * How the workload was created.
     */
    origin?: schema.WorkloadOrigin;

    /**
     * Creating dashboard user.
     */
    createdByUserId?: string | null;

    /**
     * Creating registry token.
     */
    createdByTokenId?: string | null;
  } = {},
) {
  const id = options.id ?? generatePrefixedId('wl');
  const name = options.name ?? `Workload ${id}`;
  const provider = options.provider ?? 'github';
  const subjectOwnerId = options.subjectOwnerId ?? '1001';
  const subjectId = options.subjectId ?? uniqueName('subject');
  const claimsJson =
    options.claimsJson ??
    JSON.stringify({
      repository: `tarlane/${uniqueName('repo')}`,
    });
  const audience = options.audience ?? 'npm:registry.example.com';
  await runSql(
    db()`INSERT INTO "workloads" ${db().insert({
      id,
      name,
      provider,
      claimsJson,
      subjectOwnerId,
      subjectId,
      audience,
      readTokenTtlSeconds: options.readTokenTtlSeconds ?? 1800,
      enabled: options.enabled === false ? 0 : 1,
      origin: options.origin ?? 'dashboard',
      createdByUserId: options.createdByUserId ?? null,
      createdByTokenId: options.createdByTokenId ?? null,
    })}`,
  );

  return { id, name, provider, claimsJson, subjectOwnerId, subjectId, audience };
}

/**
 * Resolves workload grant action flags from optional test overrides and permission defaults.
 */
function resolveWorkloadGrantFlags(options: {
  permission?: schema.WorkloadPermission;
  allowPublish?: boolean;
  allowStage?: boolean;
  allowDistTag?: boolean;
}) {
  const permission = options.permission ?? 'publish';
  const isPublish = permission === 'publish';
  return {
    permission,
    allowPublish: options.allowPublish ?? isPublish,
    allowStage: options.allowStage ?? isPublish,
    allowDistTag: options.allowDistTag ?? false,
  };
}

/**
 * Inserts an npm workload grant on a package or organization.
 *
 * Without a target a new package is seeded. Publish grants default to direct and staged publish;
 * read grants have every action disabled.
 */
export async function seedWorkloadGrant(
  options: {
    /**
     * Grant id; defaults to a generated `wg_` id.
     */
    id?: string;

    /**
     * Workload receiving the grant; defaults to a new workload.
     */
    workloadId?: string;

    /**
     * Package target.
     */
    packageName?: string;

    /**
     * Organization target.
     */
    organizationId?: string;

    /**
     * Granted permission.
     */
    permission?: schema.WorkloadPermission;

    /**
     * Whether direct publishes are allowed.
     */
    allowPublish?: boolean;

    /**
     * Whether staged publishes are allowed.
     */
    allowStage?: boolean;

    /**
     * Whether dist-tag changes are allowed.
     */
    allowDistTag?: boolean;

    /**
     * Granting dashboard user.
     */
    grantedByUserId?: string | null;

    /**
     * Granting registry token.
     */
    grantedByTokenId?: string | null;
  } = {},
) {
  const id = options.id ?? generatePrefixedId('wg');
  const workloadId = options.workloadId ?? (await seedWorkload()).id;
  const organizationId = options.organizationId ?? null;
  const packageName =
    options.packageName ?? (organizationId === null ? (await seedPackage()).name : null);
  const { permission, allowPublish, allowStage, allowDistTag } = resolveWorkloadGrantFlags(options);
  await runSql(
    db()`INSERT INTO "npm_workload_grants" ${db().insert({
      id,
      workloadId,
      packageName,
      organizationId,
      permission,
      allowPublish: Number(allowPublish),
      allowStage: Number(allowStage),
      allowDistTag: Number(allowDistTag),
      grantedByUserId: options.grantedByUserId ?? null,
      grantedByTokenId: options.grantedByTokenId ?? null,
    })}`,
  );

  return {
    id,
    workloadId,
    packageName,
    organizationId,
    permission,
    allowPublish,
    allowStage,
    allowDistTag,
  };
}

/**
 * Applies SQL migration files in filename order, each in its own transaction, as D1 does.
 */
function applySqlMigrations(sqliteDb: SchemaTestDatabase) {
  const migrationFiles = readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .toSorted((left, right) => left.localeCompare(right));
  if (migrationFiles.length === 0) {
    throw new Error(`No SQL migrations found in ${migrationsDir}`);
  }

  for (const migrationFile of migrationFiles) {
    const migrationSql = readFileSync(new URL(migrationFile, migrationsUrl), 'utf8');
    sqliteDb.exec(`BEGIN;\n${migrationSql}\nCOMMIT;`);
  }
}

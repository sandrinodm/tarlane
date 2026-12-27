import { Schema } from 'effect';

/**
 * Pattern for a safe, unambiguous Tarlane deployment stage name.
 */
const STAGE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/u;

/**
 * Pattern for a 64-character lowercase hexadecimal SHA-256 digest.
 */
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;

/**
 * Pattern for a Cloudflare account identifier (32-character hexadecimal string).
 */
export const CLOUDFLARE_ACCOUNT_ID_PATTERN = /^[0-9a-f]{32}$/iu;

/**
 * Validates a Tarlane stage name.
 */
export const StageNameSchema = Schema.String.check(Schema.isPattern(STAGE_NAME_PATTERN));

/**
 * Validates a 64-character lowercase hex SHA-256 digest.
 */
const Sha256HexSchema = Schema.String.check(Schema.isPattern(SHA256_HEX_PATTERN));

/**
 * Login provider identifier schema.
 */
const LoginProviderIdSchema = Schema.Literals(['auth0', 'github', 'google', 'okta']);

/**
 * Ordered SQL migration metadata included in a packaged release manifest.
 */
const ManifestMigrationSchema = Schema.Struct({
  /**
   * Original SQL migration filename.
   */
  name: Schema.String,

  /**
   * Lowercase hex SHA-256 digest of the original SQL file contents.
   */
  sha256: Sha256HexSchema,

  /**
   * Whether applying this migration breaks earlier Worker code (for example, dropping or rebuilding
   * tables read by previous releases).
   */
  breakingForOlderCode: Schema.Boolean,

  /**
   * Short description of the schema change.
   */
  summary: Schema.String,
});

/**
 * Packaged release migration entry type.
 */
export type ManifestMigration = typeof ManifestMigrationSchema.Type;

/**
 * Integrity metadata for one packaged Worker entrypoint module.
 */
const EntrypointArtifactSchema = Schema.Struct({
  /**
   * POSIX relative path from the installed package root.
   */
  path: Schema.String,

  /**
   * Lowercase hex SHA-256 digest of the bundled module file.
   */
  sha256: Sha256HexSchema,
});

/**
 * Integrity metadata for the prebuilt dashboard static assets directory.
 */
const AssetsDirectoryArtifactSchema = Schema.Struct({
  /**
   * POSIX relative path from the installed package root.
   */
  path: Schema.String,

  /**
   * Total number of files in the packaged static assets directory.
   */
  fileCount: Schema.Number,

  /**
   * Deterministic SHA-256 digest over the sorted `(relativePath, sha256)` asset manifest.
   */
  manifestSha256: Sha256HexSchema,
});

/**
 * Supported schema version of `release-manifest.json`.
 */
export const RELEASE_MANIFEST_SCHEMA_VERSION = 1 as const;

/**
 * Versioned release manifest shipped inside every `@tarlane/cli` npm package.
 */
export const ReleaseManifestSchema = Schema.Struct({
  /**
   * Manifest format version.
   */
  schemaVersion: Schema.Literal(RELEASE_MANIFEST_SCHEMA_VERSION),

  /**
   * Published npm package name.
   */
  packageName: Schema.Literal('@tarlane/cli'),

  /**
   * Semantic version of this Tarlane release (derived from `apps/cli/package.json`).
   */
  releaseVersion: Schema.String,

  /**
   * Cloudflare Workers compatibility date pinned by this release.
   */
  compatibilityDate: Schema.String,

  /**
   * Earliest installed release version eligible for in-place upgrade to this release.
   */
  minimumCompatibleVersion: Schema.String,

  /**
   * Earliest release version that remains schema-compatible without crossing a breaking migration.
   */
  rollbackFloorVersion: Schema.String,

  /**
   * Relative paths and digests of all prebuilt Worker bundles and client assets.
   */
  entrypoints: Schema.Struct({
    /**
     * Prebuilt npm registry Worker module.
     */
    npm: EntrypointArtifactSchema,

    /**
     * Prebuilt Docker registry Worker module.
     */
    docker: EntrypointArtifactSchema,

    /**
     * Prebuilt dashboard Worker server module.
     */
    webServer: EntrypointArtifactSchema,

    /**
     * Prebuilt dashboard static client assets directory.
     */
    webAssetsDir: AssetsDirectoryArtifactSchema,
  }),

  /**
   * Relative path to the directory containing every original SQL migration file.
   */
  migrationsDir: Schema.String,

  /**
   * Ordered migration entries with SHA-256 digests and backward-compatibility markers.
   */
  migrations: Schema.Array(ManifestMigrationSchema),
});

/**
 * Validated release manifest type.
 */
export type ReleaseManifest = typeof ReleaseManifestSchema.Type;

/**
 * Non-secret effective deployment settings persisted in remote state or supplied via config files.
 */
export const EffectiveSettingsSchema = Schema.Struct({
  /**
   * Worker log level (`trace`, `debug`, `info`, `warn`, `error`, `fatal`, `none`).
   */
  logLevel: Schema.String,

  /**
   * Custom dashboard hostname, when configured.
   */
  webDomain: Schema.optional(Schema.String),

  /**
   * Custom npm registry hostname, when configured.
   */
  npmDomain: Schema.optional(Schema.String),

  /**
   * Custom Docker registry hostname, when configured.
   */
  dockerDomain: Schema.optional(Schema.String),

  /**
   * Stage authorized to own configured custom domains.
   */
  domainStage: Schema.optional(Schema.String),

  /**
   * Whether npm registry reads require authentication.
   */
  registryRequireAuth: Schema.Boolean,

  /**
   * Whether Docker registry requests require authentication.
   */
  dockerRequireAuth: Schema.Boolean,

  /**
   * Whether Docker manifest/tag deletes are enabled.
   */
  dockerEnableDelete: Schema.Boolean,

  /**
   * Visibility policy for unauthorized requests to private packages (`hide` or `reveal`).
   */
  privateNotFoundMode: Schema.Literals(['hide', 'reveal']),

  /**
   * First-run administrator email address, when configured.
   */
  adminEmail: Schema.optional(Schema.String),

  /**
   * Cloudflare account ID used for Analytics Engine download queries, when configured.
   */
  cloudflareAccountId: Schema.optional(Schema.String),

  /**
   * Idle dashboard session lifetime in seconds.
   */
  sessionIdleLifetimeSeconds: Schema.optional(Schema.Number),

  /**
   * Absolute dashboard session lifetime in seconds.
   */
  sessionAbsoluteLifetimeSeconds: Schema.optional(Schema.Number),

  /**
   * GitHub OAuth client ID.
   */
  githubClientId: Schema.optional(Schema.String),

  /**
   * Google OAuth client ID.
   */
  googleClientId: Schema.optional(Schema.String),

  /**
   * Normalized Okta issuer URL.
   */
  oktaIssuer: Schema.optional(Schema.String),

  /**
   * Okta OIDC client ID.
   */
  oktaClientId: Schema.optional(Schema.String),

  /**
   * Okta token endpoint client authentication override.
   */
  oktaTokenAuthMethod: Schema.optional(
    Schema.Literals(['client_secret_basic', 'client_secret_post']),
  ),

  /**
   * Whether Okta Universal Logout is enabled.
   */
  oktaUniversalLogoutEnabled: Schema.Boolean,

  /**
   * Okta Universal Logout issuer override.
   */
  oktaUniversalLogoutIssuer: Schema.optional(Schema.String),

  /**
   * Whether Okta Universal Logout also revokes registry tokens.
   */
  oktaUniversalLogoutRevokeRegistryTokens: Schema.Boolean,

  /**
   * Normalized Auth0 issuer URL.
   */
  auth0Issuer: Schema.optional(Schema.String),

  /**
   * Auth0 OIDC client ID.
   */
  auth0ClientId: Schema.optional(Schema.String),

  /**
   * Auth0 token endpoint client authentication override.
   */
  auth0TokenAuthMethod: Schema.optional(
    Schema.Literals(['client_secret_basic', 'client_secret_post']),
  ),

  /**
   * Allowed Auth0 connection strategy names.
   */
  auth0AllowedConnections: Schema.optional(Schema.Array(Schema.String)),

  /**
   * Whether Auth0 Back-Channel Logout is enabled.
   */
  auth0BackchannelLogoutEnabled: Schema.Boolean,
});

/**
 * Non-secret effective settings type.
 */
export type EffectiveSettings = typeof EffectiveSettingsSchema.Type;

/**
 * Migration identity pair persisted in deployment records and backup records.
 */
const AppliedMigrationRecordSchema = Schema.Struct({
  /**
   * Original SQL migration filename.
   */
  name: Schema.String,

  /**
   * Lowercase hex SHA-256 digest of the migration SQL.
   */
  sha256: Sha256HexSchema,
});

/**
 * Applied migration record type.
 */
export type AppliedMigrationRecord = typeof AppliedMigrationRecordSchema.Type;

/**
 * Supported schema version of the remote `DeploymentRecord`.
 */
export const DEPLOYMENT_RECORD_SCHEMA_VERSION = 1 as const;

/**
 * Safe, non-secret deployment record stored in stack outputs under `tarlane`.
 */
export const DeploymentRecordSchema = Schema.Struct({
  /**
   * Deployment record schema version.
   */
  schemaVersion: Schema.Literal(DEPLOYMENT_RECORD_SCHEMA_VERSION),

  /**
   * Stack name (always `Tarlane`).
   */
  stackName: Schema.Literal('Tarlane'),

  /**
   * Deployment stage name.
   */
  stage: StageNameSchema,

  /**
   * Cloudflare account ID that owns the deployed resources.
   */
  accountId: Schema.String,

  /**
   * Installed Tarlane release version.
   */
  releaseVersion: Schema.String,

  /**
   * Release manifest schema version used to deploy this stage.
   */
  manifestSchemaVersion: Schema.Number,

  /**
   * Deployed Cloudflare resource identifiers.
   */
  resources: Schema.Struct({
    /**
     * D1 database UUID.
     */
    databaseId: Schema.String,

    /**
     * D1 database name.
     */
    databaseName: Schema.String,

    /**
     * R2 bucket name.
     */
    bucketName: Schema.String,

    /**
     * Analytics Engine dataset name.
     */
    downloadsDataset: Schema.String,

    /**
     * Npm registry Worker script name.
     */
    npmWorkerName: Schema.String,

    /**
     * Last deployed npm registry Worker version ID.
     */
    npmVersionId: Schema.optional(Schema.String),

    /**
     * Docker registry Worker script name.
     */
    dockerWorkerName: Schema.String,

    /**
     * Last deployed Docker registry Worker version ID.
     */
    dockerVersionId: Schema.optional(Schema.String),

    /**
     * Dashboard Worker script name.
     */
    webWorkerName: Schema.String,

    /**
     * Last deployed dashboard Worker version ID.
     */
    webVersionId: Schema.optional(Schema.String),
  }),

  /**
   * Effective public service URLs.
   */
  urls: Schema.Struct({
    /**
     * Dashboard URL.
     */
    web: Schema.String,

    /**
     * Npm registry URL.
     */
    npmRegistry: Schema.String,

    /**
     * Docker registry URL.
     */
    dockerRegistry: Schema.String,
  }),

  /**
   * Effective non-secret settings applied to the stage.
   */
  settings: EffectiveSettingsSchema,

  /**
   * Dashboard login providers enabled on the stage.
   */
  enabledProviders: Schema.Array(LoginProviderIdSchema),

  /**
   * Sorted list of operator-supplied secret environment variable names required for updates.
   */
  requiredSecrets: Schema.Array(Schema.String),

  /**
   * Ordered migration history applied by the installed release.
   */
  migrations: Schema.Array(AppliedMigrationRecordSchema),

  /**
   * Onboarding completion state (including two-step `workers.dev` callback registration).
   */
  onboarding: Schema.Struct({
    /**
     * Whether a login provider has been configured.
     */
    status: Schema.Literals(['pending_provider', 'configured']),

    /**
     * Whether the stage uses custom hostnames or generated `workers.dev` URLs.
     */
    domainMode: Schema.Literals(['custom', 'workers_dev']),

    /**
     * Whether first-admin seeding was configured.
     */
    adminSeedConfigured: Schema.Boolean,
  }),
});

/**
 * Validated remote deployment record type.
 */
export type DeploymentRecord = typeof DeploymentRecordSchema.Type;

/**
 * Environment variable names of the operator secrets that enable an optional feature. Unlike login
 * provider secrets, no other setting implies them.
 */
export const OPTIONAL_FEATURE_SECRET_NAMES = [
  'ANALYTICS_API_TOKEN',
  'NPM_SIGNING_PRIVATE_KEY',
  'TRUSTED_PUBLISHING_GITHUB_TOKEN',
  'TRUSTED_PUBLISHING_GITLAB_TOKEN',
] as const;

/**
 * Non-secret configuration file accepted by `deploy --config` and `configure --config`. Plaintext
 * secret values are forbidden; supply secrets via environment variables or masked prompts.
 */
export const ConfigFileInputSchema = Schema.Struct({
  /**
   * Optional target stage name.
   */
  stage: Schema.optional(StageNameSchema),

  /**
   * Optional target Cloudflare account ID.
   */
  accountId: Schema.optional(Schema.String),

  /**
   * Optional Alchemy profile name.
   */
  profile: Schema.optional(Schema.String),

  /**
   * Worker log level.
   */
  logLevel: Schema.optional(Schema.String),

  /**
   * Custom dashboard hostname, or `null` to clear to generated `workers.dev`.
   */
  webDomain: Schema.optional(Schema.NullOr(Schema.String)),

  /**
   * Custom npm registry hostname, or `null` to clear to generated `workers.dev`.
   */
  npmDomain: Schema.optional(Schema.NullOr(Schema.String)),

  /**
   * Custom Docker registry hostname, or `null` to clear to generated `workers.dev`.
   */
  dockerDomain: Schema.optional(Schema.NullOr(Schema.String)),

  /**
   * Stage authorized to own custom domains.
   */
  domainStage: Schema.optional(Schema.NullOr(Schema.String)),

  /**
   * Whether npm registry reads require authentication.
   */
  registryRequireAuth: Schema.optional(Schema.Boolean),

  /**
   * Whether Docker registry requests require authentication.
   */
  dockerRequireAuth: Schema.optional(Schema.Boolean),

  /**
   * Whether Docker manifest/tag deletes are enabled.
   */
  dockerEnableDelete: Schema.optional(Schema.Boolean),

  /**
   * Private package not-found visibility mode (`hide` or `reveal`).
   */
  privateNotFoundMode: Schema.optional(Schema.Literals(['hide', 'reveal'])),

  /**
   * First-run administrator email address, or `null` to unset.
   */
  adminEmail: Schema.optional(Schema.NullOr(Schema.String)),

  /**
   * Cloudflare account ID for Analytics Engine queries, or `null` to unset.
   */
  cloudflareAccountId: Schema.optional(Schema.NullOr(Schema.String)),

  /**
   * Idle dashboard session lifetime override in seconds, or `null` to restore default.
   */
  sessionIdleLifetimeSeconds: Schema.optional(Schema.NullOr(Schema.Number)),

  /**
   * Absolute dashboard session lifetime override in seconds, or `null` to restore default.
   */
  sessionAbsoluteLifetimeSeconds: Schema.optional(Schema.NullOr(Schema.Number)),

  /**
   * GitHub OAuth client ID, or `null` to disable GitHub login.
   */
  githubClientId: Schema.optional(Schema.NullOr(Schema.String)),

  /**
   * Google OAuth client ID, or `null` to disable Google login.
   */
  googleClientId: Schema.optional(Schema.NullOr(Schema.String)),

  /**
   * Okta OIDC issuer URL, or `null` to disable Okta login.
   */
  oktaIssuer: Schema.optional(Schema.NullOr(Schema.String)),

  /**
   * Okta OIDC client ID, or `null` to disable Okta login.
   */
  oktaClientId: Schema.optional(Schema.NullOr(Schema.String)),

  /**
   * Okta token endpoint client authentication override, or `null` to clear.
   */
  oktaTokenAuthMethod: Schema.optional(
    Schema.NullOr(Schema.Literals(['client_secret_basic', 'client_secret_post'])),
  ),

  /**
   * Whether Okta Universal Logout is enabled.
   */
  oktaUniversalLogoutEnabled: Schema.optional(Schema.Boolean),

  /**
   * Okta Universal Logout issuer override, or `null` to clear.
   */
  oktaUniversalLogoutIssuer: Schema.optional(Schema.NullOr(Schema.String)),

  /**
   * Whether Okta Universal Logout also revokes registry tokens.
   */
  oktaUniversalLogoutRevokeRegistryTokens: Schema.optional(Schema.Boolean),

  /**
   * Auth0 OIDC issuer URL, or `null` to disable Auth0 login.
   */
  auth0Issuer: Schema.optional(Schema.NullOr(Schema.String)),

  /**
   * Auth0 OIDC client ID, or `null` to disable Auth0 login.
   */
  auth0ClientId: Schema.optional(Schema.NullOr(Schema.String)),

  /**
   * Auth0 token endpoint client authentication override, or `null` to clear.
   */
  auth0TokenAuthMethod: Schema.optional(
    Schema.NullOr(Schema.Literals(['client_secret_basic', 'client_secret_post'])),
  ),

  /**
   * Allowed Auth0 connection strategies, or `null` to allow all connections. An empty list or a
   * blank entry is rejected, so the restriction is only removed on purpose.
   */
  auth0AllowedConnections: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),

  /**
   * Whether Auth0 Back-Channel Logout is enabled.
   */
  auth0BackchannelLogoutEnabled: Schema.optional(Schema.Boolean),

  /**
   * Names of additional optional feature secrets enabled by this config. Features the stage already
   * uses stay enabled when omitted. Secret values themselves are always read from the environment
   * or masked prompts.
   */
  enabledOptionalSecrets: Schema.optional(
    Schema.Array(Schema.Literals(OPTIONAL_FEATURE_SECRET_NAMES)),
  ),

  /**
   * Names of optional feature secrets to remove from the stage, which turns their features off.
   */
  disabledOptionalSecrets: Schema.optional(
    Schema.Array(Schema.Literals(OPTIONAL_FEATURE_SECRET_NAMES)),
  ),
});

/**
 * Validated non-secret config file input type.
 */
export type ConfigFileInput = typeof ConfigFileInputSchema.Type;

/**
 * Supported schema version of recovery/backup records written by `backup` and pre-upgrade
 * checkpoints.
 */
export const BACKUP_RECORD_SCHEMA_VERSION = 1 as const;

/**
 * Recovery record created by `tarlane backup` or automatically before an existing-stage update.
 */
export const BackupRecordSchema = Schema.Struct({
  /**
   * Backup record schema version.
   */
  schemaVersion: Schema.Literal(BACKUP_RECORD_SCHEMA_VERSION),

  /**
   * Distinguishes an operator-initiated backup from an automatic pre-change checkpoint.
   */
  kind: Schema.Literals(['backup', 'checkpoint']),

  /**
   * ISO-8601 UTC timestamp when the record was created.
   */
  createdAt: Schema.String,

  /**
   * Cloudflare account ID that owns the stage.
   */
  accountId: Schema.String,

  /**
   * Stack name (always `Tarlane`).
   */
  stackName: Schema.Literal('Tarlane'),

  /**
   * Stage name.
   */
  stage: StageNameSchema,

  /**
   * Installed Tarlane release version captured in this record.
   */
  releaseVersion: Schema.String,

  /**
   * Storage and Worker resource identifiers captured from the stage.
   */
  resources: Schema.Struct({
    /**
     * D1 database UUID.
     */
    databaseId: Schema.String,

    /**
     * D1 database name.
     */
    databaseName: Schema.String,

    /**
     * R2 bucket name.
     */
    bucketName: Schema.String,

    /**
     * Analytics Engine dataset name.
     */
    downloadsDataset: Schema.String,

    /**
     * Npm registry Worker script name.
     */
    npmWorkerName: Schema.String,

    /**
     * Docker registry Worker script name.
     */
    dockerWorkerName: Schema.String,

    /**
     * Dashboard Worker script name.
     */
    webWorkerName: Schema.String,
  }),

  /**
   * Active Worker version IDs for all three Tarlane Workers at capture time.
   */
  workerVersions: Schema.Struct({
    /**
     * Active npm registry Worker version ID. Absent when the Worker didn't exist.
     */
    npm: Schema.optional(Schema.String),

    /**
     * Active Docker registry Worker version ID. Absent when the Worker didn't exist.
     */
    docker: Schema.optional(Schema.String),

    /**
     * Active dashboard Worker version ID. Absent when the Worker didn't exist.
     */
    web: Schema.optional(Schema.String),
  }),

  /**
   * Time-limited D1 Time Travel checkpoint bookmark.
   */
  d1Bookmark: Schema.Struct({
    /**
     * Opaque D1 Time Travel bookmark identifier.
     */
    bookmark: Schema.String,

    /**
     * ISO-8601 UTC timestamp when the bookmark was fetched.
     */
    capturedAt: Schema.String,

    /**
     * Retention and scope warning for operators.
     */
    retentionNotice: Schema.String,
  }),

  /**
   * Ordered applied migration history captured from the stage.
   */
  migrations: Schema.Array(AppliedMigrationRecordSchema),

  /**
   * Optional durable D1 SQL dump captured alongside the recovery record.
   */
  d1Export: Schema.optional(
    Schema.Struct({
      /**
       * Filename or path of the exported SQL dump.
       */
      file: Schema.String,

      /**
       * Lowercase hex SHA-256 digest of the downloaded SQL file.
       */
      sha256: Sha256HexSchema,

      /**
       * File size in bytes.
       */
      bytes: Schema.Number,
    }),
  ),

  /**
   * Optional R2 bucket inventory captured alongside the recovery record.
   */
  r2Inventory: Schema.optional(
    Schema.Struct({
      /**
       * R2 bucket name inventoried.
       */
      bucketName: Schema.String,

      /**
       * Number of objects counted.
       */
      objectCount: Schema.Number,

      /**
       * Total size of counted objects in bytes.
       */
      totalBytes: Schema.Number,

      /**
       * Whether the listing hit the page limit before enumerating every object.
       */
      truncated: Schema.Boolean,

      /**
       * Optional path to the saved object key inventory JSON file.
       */
      inventoryFile: Schema.optional(Schema.String),
    }),
  ),

  /**
   * Explicit scope and recovery limitations recorded with every backup.
   */
  limitations: Schema.Array(Schema.String),
});

/**
 * Validated backup/checkpoint record type.
 */
export type BackupRecord = typeof BackupRecordSchema.Type;

/**
 * Default non-secret settings for a fresh private-by-default Tarlane deployment.
 */
export const DEFAULT_EFFECTIVE_SETTINGS: EffectiveSettings = {
  /**
   * Default Worker log threshold.
   */
  logLevel: 'info',

  /**
   * Default private npm registry access gate.
   */
  registryRequireAuth: true,

  /**
   * Default private Docker registry access gate.
   */
  dockerRequireAuth: true,

  /**
   * Default Docker manifest/tag delete setting (disabled).
   */
  dockerEnableDelete: false,

  /**
   * Default private package not-found visibility mode.
   */
  privateNotFoundMode: 'hide',

  /**
   * Default Okta Universal Logout state (disabled).
   */
  oktaUniversalLogoutEnabled: false,

  /**
   * Default Okta Universal Logout registry token revocation state (disabled).
   */
  oktaUniversalLogoutRevokeRegistryTokens: false,

  /**
   * Default Auth0 Back-Channel Logout state (disabled).
   */
  auth0BackchannelLogoutEnabled: false,
};

import type * as Output from 'alchemy/Output';

import type { DeploySettings } from './config/settings.ts';

/**
 * One ordered SQL migration entry recorded in a packaged release manifest and deployment record.
 */
export interface TarlaneMigrationEntry {
  /**
   * Original SQL migration filename.
   */
  readonly name: string;

  /**
   * Lowercase hex SHA-256 digest of the original migration SQL file.
   */
  readonly sha256: string;
}

/**
 * Onboarding status persisted alongside packaged deployments.
 */
interface DeploymentOnboardingState {
  /**
   * Whether a login provider is configured or awaiting callback registration.
   */
  readonly status: 'pending_provider' | 'configured';

  /**
   * Whether the stage serves on custom domains or generated `workers.dev` addresses.
   */
  readonly domainMode: 'custom' | 'workers_dev';

  /**
   * Whether first-admin seeding was configured on this deployment.
   */
  readonly adminSeedConfigured: boolean;
}

/**
 * Builds the non-secret `tarlane` deployment record output persisted for packaged deployments.
 */
export function buildPackagedOutput(params: {
  readonly schemaVersion: 1;
  readonly stackName: 'Tarlane';
  readonly stage: string;
  readonly releaseVersion: string;
  readonly manifestSchemaVersion: number;
  readonly migrations: ReadonlyArray<TarlaneMigrationEntry>;
  readonly settings: DeploySettings;
  readonly effectiveDomainStage: string | undefined;
  readonly hasCustomDomain: boolean;
  readonly database: {
    readonly accountId: Output.Output<string>;
    readonly databaseId: Output.Output<string>;
    readonly databaseName: Output.Output<string>;
  };
  readonly bucket: { readonly bucketName: Output.Output<string> };
  readonly downloads: { readonly dataset: string };
  readonly npmRegistry: {
    readonly url: Output.Output<string | undefined>;
    readonly workerName: Output.Output<string>;
    readonly versionId: Output.Output<string | undefined>;
  };
  readonly dockerRegistry: {
    readonly url: Output.Output<string | undefined>;
    readonly workerName: Output.Output<string>;
    readonly versionId: Output.Output<string | undefined>;
  };
  readonly web: {
    readonly url: Output.Output<string | undefined>;
    readonly workerName: Output.Output<string>;
    readonly versionId: Output.Output<string | undefined>;
  };
}) {
  const providersEnabled = enabledLoginProviders(params.settings);
  const onboarding: DeploymentOnboardingState = {
    status: providersEnabled.length > 0 ? 'configured' : 'pending_provider',
    domainMode: params.hasCustomDomain ? 'custom' : 'workers_dev',
    adminSeedConfigured: params.settings.adminEmail !== undefined,
  };
  return {
    web: params.web.url,
    npmRegistry: params.npmRegistry.url,
    dockerRegistry: params.dockerRegistry.url,
    tarlane: {
      schemaVersion: params.schemaVersion,
      stackName: params.stackName,
      stage: params.stage,
      accountId: params.database.accountId,
      releaseVersion: params.releaseVersion,
      manifestSchemaVersion: params.manifestSchemaVersion,
      resources: {
        databaseId: params.database.databaseId,
        databaseName: params.database.databaseName,
        bucketName: params.bucket.bucketName,
        downloadsDataset: params.downloads.dataset,
        npmWorkerName: params.npmRegistry.workerName,
        npmVersionId: params.npmRegistry.versionId,
        dockerWorkerName: params.dockerRegistry.workerName,
        dockerVersionId: params.dockerRegistry.versionId,
        webWorkerName: params.web.workerName,
        webVersionId: params.web.versionId,
      },
      urls: {
        web: params.web.url,
        npmRegistry: params.npmRegistry.url,
        dockerRegistry: params.dockerRegistry.url,
      },
      settings: effectiveSettingsSnapshot(params.settings, params.effectiveDomainStage),
      enabledProviders: providersEnabled,
      requiredSecrets: requiredSecretNames(params.settings),
      migrations: params.migrations,
      onboarding,
    },
  };
}

/**
 * Login provider identifiers supported by the Tarlane dashboard.
 */
export type LoginProviderId = 'auth0' | 'github' | 'google' | 'okta';

/**
 * Non-secret effective settings snapshot persisted in the operator deployment record.
 */
export interface EffectiveSettingsSnapshot {
  /**
   * Effective Worker log level.
   */
  readonly logLevel: string;

  /**
   * Custom dashboard hostname, if configured.
   */
  readonly webDomain: string | undefined;

  /**
   * Custom npm registry hostname, if configured.
   */
  readonly npmDomain: string | undefined;

  /**
   * Custom Docker registry hostname, if configured.
   */
  readonly dockerDomain: string | undefined;

  /**
   * Stage authorized to own configured custom domains.
   */
  readonly domainStage: string | undefined;

  /**
   * Whether npm registry reads require authentication.
   */
  readonly registryRequireAuth: boolean;

  /**
   * Whether Docker registry requests require authentication.
   */
  readonly dockerRequireAuth: boolean;

  /**
   * Whether Docker manifest and tag deletes are enabled.
   */
  readonly dockerEnableDelete: boolean;

  /**
   * Private package not-found visibility mode (`hide` or `reveal`).
   */
  readonly privateNotFoundMode: 'hide' | 'reveal';

  /**
   * First-run administrator email address, if set.
   */
  readonly adminEmail: string | undefined;

  /**
   * Cloudflare account ID bound for Analytics Engine queries, if set.
   */
  readonly cloudflareAccountId: string | undefined;

  /**
   * Idle dashboard session lifetime override in seconds.
   */
  readonly sessionIdleLifetimeSeconds: number | undefined;

  /**
   * Absolute dashboard session lifetime override in seconds.
   */
  readonly sessionAbsoluteLifetimeSeconds: number | undefined;

  /**
   * GitHub OAuth client ID, if enabled.
   */
  readonly githubClientId: string | undefined;

  /**
   * Google OAuth client ID, if enabled.
   */
  readonly googleClientId: string | undefined;

  /**
   * Normalized Okta issuer URL, if enabled.
   */
  readonly oktaIssuer: string | undefined;

  /**
   * Okta OIDC client ID, if enabled.
   */
  readonly oktaClientId: string | undefined;

  /**
   * Okta token endpoint client authentication override.
   */
  readonly oktaTokenAuthMethod: 'client_secret_basic' | 'client_secret_post' | undefined;

  /**
   * Whether Okta Universal Logout is enabled.
   */
  readonly oktaUniversalLogoutEnabled: boolean;

  /**
   * Okta Universal Logout issuer override.
   */
  readonly oktaUniversalLogoutIssuer: string | undefined;

  /**
   * Whether Okta Universal Logout also revokes registry tokens.
   */
  readonly oktaUniversalLogoutRevokeRegistryTokens: boolean;

  /**
   * Normalized Auth0 issuer URL, if enabled.
   */
  readonly auth0Issuer: string | undefined;

  /**
   * Auth0 OIDC client ID, if enabled.
   */
  readonly auth0ClientId: string | undefined;

  /**
   * Auth0 token endpoint client authentication override.
   */
  readonly auth0TokenAuthMethod: 'client_secret_basic' | 'client_secret_post' | undefined;

  /**
   * Allowed Auth0 connection strategies, if restricted.
   */
  readonly auth0AllowedConnections: ReadonlyArray<string> | undefined;

  /**
   * Whether Auth0 Back-Channel Logout is enabled.
   */
  readonly auth0BackchannelLogoutEnabled: boolean;
}

/**
 * Returns the sorted list of dashboard login providers enabled by `settings`.
 */
export function enabledLoginProviders(settings: {
  readonly auth0ClientId?: string | undefined;
  readonly auth0Issuer?: string | undefined;
  readonly githubClientId?: string | undefined;
  readonly googleClientId?: string | undefined;
  readonly oktaClientId?: string | undefined;
  readonly oktaIssuer?: string | undefined;
}): ReadonlyArray<LoginProviderId> {
  const providers: Array<LoginProviderId> = [];
  if (settings.auth0Issuer !== undefined && settings.auth0ClientId !== undefined) {
    providers.push('auth0');
  }

  if (settings.githubClientId !== undefined) {
    providers.push('github');
  }

  if (settings.googleClientId !== undefined) {
    providers.push('google');
  }

  if (settings.oktaIssuer !== undefined && settings.oktaClientId !== undefined) {
    providers.push('okta');
  }

  return providers;
}

/**
 * Returns the exact sorted list of operator-supplied secret environment variable names required by
 * `settings`.
 */
export function requiredSecretNames(settings: DeploySettings): ReadonlyArray<string> {
  const names: Array<string> = [];
  if (settings.analyticsApiTokenConfigured) {
    names.push('ANALYTICS_API_TOKEN');
  }

  if (settings.auth0Issuer !== undefined && settings.auth0ClientId !== undefined) {
    names.push('AUTH0_CLIENT_SECRET');
  }

  if (settings.githubClientId !== undefined) {
    names.push('GITHUB_CLIENT_SECRET');
  }

  if (settings.googleClientId !== undefined) {
    names.push('GOOGLE_CLIENT_SECRET');
  }

  if (settings.npmSigningKeyConfigured) {
    names.push('NPM_SIGNING_PRIVATE_KEY');
  }

  if (settings.oktaIssuer !== undefined && settings.oktaClientId !== undefined) {
    names.push('OKTA_CLIENT_SECRET');
  }

  if (settings.trustedPublishingGithubTokenConfigured) {
    names.push('TRUSTED_PUBLISHING_GITHUB_TOKEN');
  }

  if (settings.trustedPublishingGitlabTokenConfigured) {
    names.push('TRUSTED_PUBLISHING_GITLAB_TOKEN');
  }

  return names;
}

/**
 * Projects validated deployment settings onto a safe, non-secret snapshot.
 */
export function effectiveSettingsSnapshot(
  settings: DeploySettings,
  domainStage: string | undefined,
): EffectiveSettingsSnapshot {
  return {
    logLevel: settings.logLevel,
    webDomain: settings.webDomain,
    npmDomain: settings.npmDomain,
    dockerDomain: settings.dockerDomain,
    domainStage,
    registryRequireAuth: settings.registryRequireAuth,
    dockerRequireAuth: settings.dockerRequireAuth,
    dockerEnableDelete: settings.dockerEnableDelete,
    privateNotFoundMode: settings.privateNotFoundMode,
    adminEmail: settings.adminEmail,
    cloudflareAccountId: settings.cloudflareAccountId,
    sessionIdleLifetimeSeconds: settings.sessionIdleLifetimeSeconds,
    sessionAbsoluteLifetimeSeconds: settings.sessionAbsoluteLifetimeSeconds,
    githubClientId: settings.githubClientId,
    googleClientId: settings.googleClientId,
    oktaIssuer: settings.oktaIssuer,
    oktaClientId: settings.oktaClientId,
    oktaTokenAuthMethod: settings.oktaTokenAuthMethod,
    oktaUniversalLogoutEnabled: settings.oktaUniversalLogoutEnabled,
    oktaUniversalLogoutIssuer: settings.oktaUniversalLogoutIssuer,
    oktaUniversalLogoutRevokeRegistryTokens: settings.oktaUniversalLogoutRevokeRegistryTokens,
    auth0Issuer: settings.auth0Issuer,
    auth0ClientId: settings.auth0ClientId,
    auth0TokenAuthMethod: settings.auth0TokenAuthMethod,
    auth0AllowedConnections: settings.auth0AllowedConnections,
    auth0BackchannelLogoutEnabled: settings.auth0BackchannelLogoutEnabled,
  };
}

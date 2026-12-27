import { dockerLimits, npmLimits } from '@tarlane/workers/defaults';
import { Config } from 'effect';

import type { DeploySettings } from '../config/settings.ts';

/**
 * Removes keys whose value is `undefined` while preserving exact optional property types.
 */
function omitUndefined<T extends object>(
  value: T,
): {
  readonly [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
  readonly [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};
/**
 * Copies the own properties whose value is defined.
 */
function omitUndefined<T extends object>(value: T): Partial<T> {
  const result: Partial<T> = {};
  for (const key in value) {
    if (Object.hasOwn(value, key) && value[key] !== undefined) {
      result[key] = value[key];
    }
  }

  return result;
}

/**
 * Npm's trusted publishing audience for a registry hostname, without any port.
 */
export function npmAudience(hostname: string): string {
  return `npm:${hostname}`;
}

/**
 * Optional `OIDC_AUDIENCE` binding for custom npm registry domains; without a custom domain the
 * Worker derives `npm:<workers.dev host>`.
 */
function npmAudienceEnv(domain: string | undefined): { OIDC_AUDIENCE?: string } {
  return domain === undefined ? {} : { OIDC_AUDIENCE: npmAudience(domain) };
}

/**
 * Optional npm registry features read from `.env` at deploy time.
 *
 * `NPM_SIGNING_PRIVATE_KEY` turns on registry signatures
 * (`apps/npm-registry/scripts/generate-signing-key.ts` creates one); `CLOUDFLARE_ACCOUNT_ID` with
 * `ANALYTICS_API_TOKEN` (Account Analytics read) turns on the downloads API. Secrets are bound as
 * Worker secrets.
 */
function npmRegistryOptionalEnv(settings: DeploySettings) {
  return omitUndefined({
    NPM_SIGNING_PRIVATE_KEY: settings.npmSigningKeyConfigured
      ? Config.Redacted('NPM_SIGNING_PRIVATE_KEY')
      : undefined,
    CLOUDFLARE_ACCOUNT_ID: settings.cloudflareAccountId,
    ANALYTICS_API_TOKEN: settings.analyticsApiTokenConfigured
      ? Config.Redacted('ANALYTICS_API_TOKEN')
      : undefined,
  });
}

/**
 * Analytics Engine query settings for the dashboard's download counts, bound only when both the
 * account id and API token are configured.
 */
function downloadStatsEnv(settings: DeploySettings, dataset: string) {
  return settings.cloudflareAccountId === undefined || !settings.analyticsApiTokenConfigured
    ? {}
    : {
        CLOUDFLARE_ACCOUNT_ID: settings.cloudflareAccountId,
        ANALYTICS_API_TOKEN: Config.Redacted('ANALYTICS_API_TOKEN'),
        DOWNLOADS_DATASET: dataset,
      };
}

/**
 * Okta OIDC and Universal Logout environment bindings when Okta is configured.
 */
function oktaProviderEnv(settings: DeploySettings) {
  if (settings.oktaIssuer === undefined || settings.oktaClientId === undefined) {
    return {};
  }

  return omitUndefined({
    OKTA_ISSUER: settings.oktaIssuer,
    OKTA_CLIENT_ID: settings.oktaClientId,
    OKTA_CLIENT_SECRET: Config.Redacted('OKTA_CLIENT_SECRET'),
    OKTA_TOKEN_AUTH_METHOD: settings.oktaTokenAuthMethod,
    OKTA_UNIVERSAL_LOGOUT_ENABLED: settings.oktaUniversalLogoutEnabled ? 'true' : undefined,
    OKTA_UNIVERSAL_LOGOUT_ISSUER: settings.oktaUniversalLogoutEnabled
      ? settings.oktaUniversalLogoutIssuer
      : undefined,
    OKTA_UNIVERSAL_LOGOUT_REVOKE_REGISTRY_TOKENS:
      settings.oktaUniversalLogoutEnabled && settings.oktaUniversalLogoutRevokeRegistryTokens
        ? 'true'
        : undefined,
  });
}

/**
 * Auth0 OIDC and Back-Channel Logout environment bindings when Auth0 is configured.
 */
function auth0ProviderEnv(settings: DeploySettings) {
  if (settings.auth0Issuer === undefined || settings.auth0ClientId === undefined) {
    return {};
  }

  return omitUndefined({
    AUTH0_ISSUER: settings.auth0Issuer,
    AUTH0_CLIENT_ID: settings.auth0ClientId,
    AUTH0_CLIENT_SECRET: Config.Redacted('AUTH0_CLIENT_SECRET'),
    AUTH0_TOKEN_AUTH_METHOD: settings.auth0TokenAuthMethod,
    AUTH0_ALLOWED_CONNECTIONS:
      settings.auth0AllowedConnections === undefined
        ? undefined
        : settings.auth0AllowedConnections.join(','),
    AUTH0_BACKCHANNEL_LOGOUT_ENABLED: settings.auth0BackchannelLogoutEnabled ? 'true' : undefined,
  });
}

/**
 * OAuth and OIDC client settings for the login providers that are configured.
 *
 * Client secrets are read from `.env` at deploy time and bound as Worker secrets; providers without
 * a client id (and issuer, for Okta and Auth0) are left disabled.
 */
function loginProviderEnv(settings: DeploySettings) {
  return {
    GITHUB_CLIENT_ID: settings.githubClientId ?? '',
    GOOGLE_CLIENT_ID: settings.googleClientId ?? '',
    ...omitUndefined({
      GITHUB_CLIENT_SECRET:
        settings.githubClientId === undefined ? undefined : Config.Redacted('GITHUB_CLIENT_SECRET'),
      GOOGLE_CLIENT_SECRET:
        settings.googleClientId === undefined ? undefined : Config.Redacted('GOOGLE_CLIENT_SECRET'),
    }),
    ...oktaProviderEnv(settings),
    ...auth0ProviderEnv(settings),
  };
}

/**
 * Dashboard session lifetimes in seconds, bound only when configured so the dashboard defaults (one
 * hour idle, one hour absolute) apply otherwise.
 */
function sessionLifetimeEnv(settings: DeploySettings) {
  return omitUndefined({
    SESSION_IDLE_LIFETIME_SECONDS:
      settings.sessionIdleLifetimeSeconds === undefined
        ? undefined
        : String(settings.sessionIdleLifetimeSeconds),
    SESSION_ABSOLUTE_LIFETIME_SECONDS:
      settings.sessionAbsoluteLifetimeSeconds === undefined
        ? undefined
        : String(settings.sessionAbsoluteLifetimeSeconds),
  });
}

/**
 * Optional GitHub and GitLab tokens used to resolve private repositories when trusted publishers
 * are created. Bound as Worker secrets to the npm registry and the dashboard, only when set.
 */
function trustedPublishingEnv(settings: DeploySettings) {
  return omitUndefined({
    TRUSTED_PUBLISHING_GITHUB_TOKEN: settings.trustedPublishingGithubTokenConfigured
      ? Config.Redacted('TRUSTED_PUBLISHING_GITHUB_TOKEN')
      : undefined,
    TRUSTED_PUBLISHING_GITLAB_TOKEN: settings.trustedPublishingGitlabTokenConfigured
      ? Config.Redacted('TRUSTED_PUBLISHING_GITLAB_TOKEN')
      : undefined,
  });
}

/**
 * Configured bindings for the npm Worker. Resource handles and generated secrets stay in the stack.
 */
export function npmBindings(settings: DeploySettings, dataset: string) {
  return {
    LOG_LEVEL: settings.logLevel,
    ...npmAudienceEnv(settings.npmDomain),
    ...npmLimits,
    PRIVATE_NOT_FOUND_MODE: settings.privateNotFoundMode,
    REGISTRY_REQUIRE_AUTH: String(settings.registryRequireAuth),
    DOWNLOADS_DATASET: dataset,
    ...npmRegistryOptionalEnv(settings),
    ...trustedPublishingEnv(settings),
  };
}

/**
 * Configured bindings for the docker Worker. Resource handles and generated secrets stay in the
 * stack.
 */
export function dockerBindings(settings: DeploySettings) {
  return {
    LOG_LEVEL: settings.logLevel,
    DOCKER_REQUIRE_AUTH: String(settings.dockerRequireAuth),
    DOCKER_ENABLE_DELETE: String(settings.dockerEnableDelete),
    ...dockerLimits,
  };
}

/**
 * Configured bindings for the web Worker. Resource handles and generated secrets stay in the stack.
 */
export function webBindings(settings: DeploySettings, dataset: string) {
  return {
    LOG_LEVEL: settings.logLevel,
    DOCKER_ENABLE_DELETE: String(settings.dockerEnableDelete),
    ...loginProviderEnv(settings),
    ...sessionLifetimeEnv(settings),
    ...trustedPublishingEnv(settings),
    ...downloadStatsEnv(settings, dataset),
  };
}

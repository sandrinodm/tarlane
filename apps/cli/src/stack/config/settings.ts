import {
  DEFAULT_SESSION_IDLE_LIFETIME_SECONDS,
  DEFAULT_SESSION_ABSOLUTE_LIFETIME_SECONDS,
} from '@tarlane/workers/defaults';
import { Config, Effect } from 'effect';

import { identitySettings } from './identity.ts';
import {
  booleanSetting,
  domainSetting,
  emailSetting,
  optionalSetting,
  positiveIntegerSetting,
  privateNotFoundModeSetting,
  secretConfigured,
  settingFailure,
} from './values.ts';

/**
 * Reads every setting from the config provider and maps the two OIDC providers onto the flat
 * settings shape. Fails with a `ConfigError` for the first invalid value.
 */
const readDeploySettings = Effect.gen(function* () {
  const loaded = yield* Config.all({
    logLevel: optionalSetting('LOG_LEVEL').pipe(
      Config.map((value) => value?.toLowerCase() ?? 'info'),
      Config.flatMap((value) =>
        ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'none'].includes(value)
          ? Config.succeed(value)
          : settingFailure('LOG_LEVEL must be trace, debug, info, warn, error, fatal or none'),
      ),
    ),
    webDomain: domainSetting('TARLANE_WEB_DOMAIN'),
    npmDomain: domainSetting('TARLANE_NPM_DOMAIN'),
    dockerDomain: domainSetting('TARLANE_DOCKER_DOMAIN'),
    registryRequireAuth: booleanSetting('REGISTRY_REQUIRE_AUTH', true),
    dockerRequireAuth: booleanSetting('DOCKER_REQUIRE_AUTH', true),
    dockerEnableDelete: booleanSetting('DOCKER_ENABLE_DELETE', false),
    ...identitySettings,
    adminEmail: emailSetting('TARLANE_ADMIN_EMAIL'),
    npmSigningKeyConfigured: secretConfigured('NPM_SIGNING_PRIVATE_KEY'),
    cloudflareAccountId: optionalSetting('CLOUDFLARE_ACCOUNT_ID'),
    analyticsApiTokenConfigured: secretConfigured('ANALYTICS_API_TOKEN'),
    sessionIdleLifetimeSeconds: positiveIntegerSetting('SESSION_IDLE_LIFETIME_SECONDS'),
    sessionAbsoluteLifetimeSeconds: positiveIntegerSetting('SESSION_ABSOLUTE_LIFETIME_SECONDS'),
    privateNotFoundMode: privateNotFoundModeSetting('PRIVATE_NOT_FOUND_MODE'),
    trustedPublishingGithubTokenConfigured: secretConfigured('TRUSTED_PUBLISHING_GITHUB_TOKEN'),
    trustedPublishingGitlabTokenConfigured: secretConfigured('TRUSTED_PUBLISHING_GITLAB_TOKEN'),
  });
  const { okta, auth0, ...rest } = loaded;
  return {
    ...rest,
    oktaIssuer: okta.issuer,
    oktaClientId: okta.clientId,
    auth0Issuer: auth0.issuer,
    auth0ClientId: auth0.clientId,
  };
});

/**
 * Validated deployment inputs. Infer the shape from the readers so adding a setting only requires
 * one declaration. Secret values are resolved separately by the Worker bindings.
 */
export type DeploySettings = Readonly<Effect.Success<typeof readDeploySettings>>;

/**
 * Loads and validates every deployment setting.
 */
export const deploySettings = Effect.gen(function* () {
  const settings = yield* readDeploySettings;
  const hosts = [settings.webDomain, settings.npmDomain, settings.dockerDomain].filter(
    (host) => host !== undefined,
  );
  if (new Set(hosts).size !== hosts.length) {
    return yield* settingFailure(
      'TARLANE_WEB_DOMAIN, TARLANE_NPM_DOMAIN and TARLANE_DOCKER_DOMAIN must be distinct',
    );
  }

  yield* requireSessionLifetimeOrder(settings);
  yield* warnAboutLoginProviders(settings);
  yield* warnAboutLogoutSettings(settings);
  yield* warnAboutDownloadCounts(settings);
  return settings;
});

/**
 * Stage that owns custom domains unless `TARLANE_DOMAIN_STAGE` names another one.
 */
export const DEFAULT_DOMAIN_STAGE = 'prod';

/**
 * Rejects cross-stage reuse before Alchemy registers any cloud resources. The default matches the
 * documented deployment stage for existing installations.
 */
export const settingsForStage = Effect.fn('Deployment.settingsForStage')(function* (stage: string) {
  const settings = yield* deploySettings;
  if (settings.webDomain || settings.npmDomain || settings.dockerDomain) {
    const owner = (yield* optionalSetting('TARLANE_DOMAIN_STAGE')) ?? DEFAULT_DOMAIN_STAGE;
    if (owner !== stage) {
      return yield* settingFailure(
        `Custom domains belong to stage "${owner}", not "${stage}". Unset all three domain settings for generated URLs or use distinct hostnames and set TARLANE_DOMAIN_STAGE for this stage.`,
      );
    }
  }

  return settings;
});

/**
 * Fails when the idle session lifetime is longer than the absolute lifetime. A missing value falls
 * back to the dashboard default, so a single override cannot invert the idle and absolute
 * lifetimes.
 */
const requireSessionLifetimeOrder = Effect.fnUntraced(function* (settings: DeploySettings) {
  const idle = settings.sessionIdleLifetimeSeconds ?? DEFAULT_SESSION_IDLE_LIFETIME_SECONDS;
  const absolute =
    settings.sessionAbsoluteLifetimeSeconds ?? DEFAULT_SESSION_ABSOLUTE_LIFETIME_SECONDS;
  if (idle > absolute) {
    return yield* settingFailure(
      `SESSION_IDLE_LIFETIME_SECONDS (${idle}) must not exceed ` +
        `SESSION_ABSOLUTE_LIFETIME_SECONDS (${absolute})`,
    );
  }

  return undefined;
});

/**
 * Logs a warning when no login provider is configured, or when Auth0 accepts every connection. The
 * warnings only log; they never fail the load.
 */
const warnAboutLoginProviders = Effect.fnUntraced(function* (settings: DeploySettings) {
  const noLoginProvider =
    settings.githubClientId === undefined &&
    settings.googleClientId === undefined &&
    settings.oktaClientId === undefined &&
    settings.auth0ClientId === undefined;
  if (noLoginProvider) {
    yield* Effect.logWarning(
      'No login provider is configured. Set GITHUB_CLIENT_ID, GOOGLE_CLIENT_ID, OKTA_ISSUER with ' +
        'OKTA_CLIENT_ID, or AUTH0_ISSUER with AUTH0_CLIENT_ID so dashboard users can sign in.',
    );
  }

  if (settings.auth0ClientId !== undefined && settings.auth0AllowedConnections === undefined) {
    yield* Effect.logWarning(
      'Auth0 login is enabled without AUTH0_ALLOWED_CONNECTIONS, so any connection of the tenant ' +
        'can sign in users with a matching verified email. Set AUTH0_ALLOWED_CONNECTIONS (for ' +
        'example "auth0,samlp") to restrict it.',
    );
  }
});

/**
 * Logs a warning when the analytics token is set without the account id its queries need.
 */
const warnAboutDownloadCounts = Effect.fnUntraced(function* (settings: DeploySettings) {
  if (settings.analyticsApiTokenConfigured && settings.cloudflareAccountId === undefined) {
    yield* Effect.logWarning(
      'ANALYTICS_API_TOKEN is set without CLOUDFLARE_ACCOUNT_ID, so npm download counts stay off. ' +
        'Set both to enable them.',
    );
  }
});

/**
 * Logs a warning for each logout setting that is switched on without the provider it needs, or that
 * has no effect while its enable flag is off.
 */
const warnAboutLogoutSettings = Effect.fnUntraced(function* (settings: DeploySettings) {
  if (settings.auth0BackchannelLogoutEnabled && settings.auth0ClientId === undefined) {
    yield* Effect.logWarning(
      'AUTH0_BACKCHANNEL_LOGOUT_ENABLED is set but Auth0 login is not configured ' +
        '(AUTH0_ISSUER and AUTH0_CLIENT_ID), so the back-channel logout endpoint answers 404.',
    );
  }

  if (settings.oktaUniversalLogoutEnabled && settings.oktaClientId === undefined) {
    yield* Effect.logWarning(
      'OKTA_UNIVERSAL_LOGOUT_ENABLED is set but Okta login is not configured ' +
        '(OKTA_ISSUER and OKTA_CLIENT_ID), so the Universal Logout endpoint answers 404.',
    );
  }

  const oktaLogoutOptionSet =
    settings.oktaUniversalLogoutRevokeRegistryTokens ||
    settings.oktaUniversalLogoutIssuer !== undefined;
  if (!settings.oktaUniversalLogoutEnabled && oktaLogoutOptionSet) {
    yield* Effect.logWarning(
      'OKTA_UNIVERSAL_LOGOUT_ISSUER or OKTA_UNIVERSAL_LOGOUT_REVOKE_REGISTRY_TOKENS ' +
        'is set without OKTA_UNIVERSAL_LOGOUT_ENABLED=true, so it has no effect.',
    );
  }
});

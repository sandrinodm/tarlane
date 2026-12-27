import { ConfigProvider, Effect, Logger, Redacted } from 'effect';

import type { ConfigFileInput, EffectiveSettings } from '../schemas.ts';
import type { DeploySettings } from '../stack/config/settings.ts';
import type { LoginProviderId } from '../stack/stack.ts';

import { CliOperatorError } from '../errors.ts';
import { OPTIONAL_FEATURE_SECRET_NAMES } from '../schemas.ts';
import { DEFAULT_DOMAIN_STAGE, settingsForStage } from '../stack/config/settings.ts';
import {
  effectiveSettingsSnapshot,
  enabledLoginProviders,
  requiredSecretNames,
} from '../stack/stack.ts';

export { diffEffectiveSettings, providerCallbackUrls } from './settings-diff.ts';
export type { SettingsDiffResult } from './settings-diff.ts';

/**
 * All operator-supplied secret environment variable names recognized by Tarlane.
 */
export const ALL_OPERATOR_SECRET_NAMES = [
  'ANALYTICS_API_TOKEN',
  'AUTH0_CLIENT_SECRET',
  'GITHUB_CLIENT_SECRET',
  'GOOGLE_CLIENT_SECRET',
  'NPM_SIGNING_PRIVATE_KEY',
  'OKTA_CLIENT_SECRET',
  'TRUSTED_PUBLISHING_GITHUB_TOKEN',
  'TRUSTED_PUBLISHING_GITLAB_TOKEN',
] as const;

/**
 * Map of operator-supplied redacted secrets keyed by their environment variable name.
 */
export type SuppliedSecrets = ReadonlyMap<string, Redacted.Redacted>;

/**
 * Flag name pattern matching secret, token, password, or private key arguments forbidden in argv.
 */
const FORBIDDEN_SECRET_ARG_PATTERN =
  /^--?(?:[a-z0-9-]*)(?:secret|password|passwd|private-key|api-token|bearer-token|auth-token|access-token|client-secret)(?:=.*)?$/iu;

/**
 * Rejects CLI arguments that attempt to pass secrets, passwords, signing keys, or bearer tokens in
 * `process.argv`.
 */
export const assertNoSecretsInArgv = Effect.fn('Cli.assertNoSecretsInArgv')(function* (
  argv: ReadonlyArray<string>,
) {
  for (const token of argv) {
    if (FORBIDDEN_SECRET_ARG_PATTERN.test(token)) {
      const flagName = token.split('=')[0] ?? token;
      return yield* new CliOperatorError({
        reason: 'secret_in_argv',
        message: `Refusing credential flag "${flagName}" in command-line arguments.`,
        guidance:
          'Never pass passwords, signing keys, or bearer tokens in CLI arguments. Provide ' +
          'operator secrets via environment variables or masked interactive prompts.',
      });
    }
  }

  return undefined;
});

/**
 * Whether an optional setting has a value other than whitespace.
 */
function isFilledIn(value: string | undefined): boolean {
  return value !== undefined && value.trim().length > 0;
}

/**
 * Computes the sorted list of operator-supplied secret names required by `settings` plus any
 * explicitly enabled optional secret features.
 */
export function desiredSecretNames(
  settings: EffectiveSettings,
  optionalEnabledSecrets: ReadonlySet<string> = new Set(),
): ReadonlyArray<string> {
  const names = new Set<string>();
  if (isFilledIn(settings.githubClientId)) {
    names.add('GITHUB_CLIENT_SECRET');
  }

  if (isFilledIn(settings.googleClientId)) {
    names.add('GOOGLE_CLIENT_SECRET');
  }

  if (isFilledIn(settings.oktaIssuer) && isFilledIn(settings.oktaClientId)) {
    names.add('OKTA_CLIENT_SECRET');
  }

  if (isFilledIn(settings.auth0Issuer) && isFilledIn(settings.auth0ClientId)) {
    names.add('AUTH0_CLIENT_SECRET');
  }

  for (const optional of OPTIONAL_FEATURE_SECRET_NAMES) {
    if (optionalEnabledSecrets.has(optional)) {
      names.add(optional);
    }
  }

  return [...names].toSorted((a, b) => a.localeCompare(b));
}

/**
 * Verifies that every required operator secret is present in `suppliedSecrets`, unless explicitly
 * removed by disabling its feature.
 */
export const assertRequiredSecretsSupplied = Effect.fn('Cli.assertRequiredSecretsSupplied')(
  function* (params: {
    readonly previousRequiredSecrets: ReadonlyArray<string>;
    readonly desiredRequiredSecrets: ReadonlyArray<string>;
    readonly suppliedSecrets: SuppliedSecrets;
    readonly explicitlyDisabledSecrets?: ReadonlySet<string> | undefined;
  }): Effect.fn.Return<ReadonlyArray<string>, CliOperatorError> {
    const disabled = params.explicitlyDisabledSecrets ?? new Set<string>();
    const required = new Set<string>(params.desiredRequiredSecrets);
    for (const previous of params.previousRequiredSecrets) {
      if (!disabled.has(previous)) {
        required.add(previous);
      }
    }

    const sortedRequired = [...required].toSorted((a, b) => a.localeCompare(b));
    const missing = sortedRequired.filter((name) => {
      const value = params.suppliedSecrets.get(name);
      return value === undefined || Redacted.value(value).trim().length === 0;
    });
    if (missing.length > 0) {
      return yield* new CliOperatorError({
        reason: 'secret_missing',
        message:
          `Missing required operator secret(s): ${missing.join(', ')}. ` +
          'Refusing to plan because omitted Worker secrets would be deleted on Cloudflare.',
        guidance:
          'Export the required secret environment variable(s) from your secret manager before ' +
          'running this command, or run interactively to enter them at masked prompts.',
      });
    }

    return sortedRequired;
  },
);

/**
 * Preserves `current` when `edit` is `undefined`, clears when `null`, or applies the new value.
 */
function resolveOptional<T>(current: T | undefined, edit: T | null | undefined): T | undefined {
  if (edit === undefined) {
    return current;
  }

  return edit === null ? undefined : edit;
}

/**
 * Merges explicit edits from a validated `ConfigFileInput` onto `base`, preserving every unedited
 * field.
 */
export function mergeEffectiveSettings(
  base: EffectiveSettings,
  edits: ConfigFileInput,
): EffectiveSettings {
  return {
    logLevel: edits.logLevel ?? base.logLevel,
    webDomain: resolveOptional(base.webDomain, edits.webDomain),
    npmDomain: resolveOptional(base.npmDomain, edits.npmDomain),
    dockerDomain: resolveOptional(base.dockerDomain, edits.dockerDomain),
    domainStage: resolveOptional(base.domainStage, edits.domainStage),
    registryRequireAuth: edits.registryRequireAuth ?? base.registryRequireAuth,
    dockerRequireAuth: edits.dockerRequireAuth ?? base.dockerRequireAuth,
    dockerEnableDelete: edits.dockerEnableDelete ?? base.dockerEnableDelete,
    privateNotFoundMode: edits.privateNotFoundMode ?? base.privateNotFoundMode,
    adminEmail: resolveOptional(base.adminEmail, edits.adminEmail),
    cloudflareAccountId: resolveOptional(base.cloudflareAccountId, edits.cloudflareAccountId),
    sessionIdleLifetimeSeconds: resolveOptional(
      base.sessionIdleLifetimeSeconds,
      edits.sessionIdleLifetimeSeconds,
    ),
    sessionAbsoluteLifetimeSeconds: resolveOptional(
      base.sessionAbsoluteLifetimeSeconds,
      edits.sessionAbsoluteLifetimeSeconds,
    ),
    githubClientId: resolveOptional(base.githubClientId, edits.githubClientId),
    googleClientId: resolveOptional(base.googleClientId, edits.googleClientId),
    oktaIssuer: resolveOptional(base.oktaIssuer, edits.oktaIssuer),
    oktaClientId: resolveOptional(base.oktaClientId, edits.oktaClientId),
    oktaTokenAuthMethod: resolveOptional(base.oktaTokenAuthMethod, edits.oktaTokenAuthMethod),
    oktaUniversalLogoutEnabled: edits.oktaUniversalLogoutEnabled ?? base.oktaUniversalLogoutEnabled,
    oktaUniversalLogoutIssuer: resolveOptional(
      base.oktaUniversalLogoutIssuer,
      edits.oktaUniversalLogoutIssuer,
    ),
    oktaUniversalLogoutRevokeRegistryTokens:
      edits.oktaUniversalLogoutRevokeRegistryTokens ?? base.oktaUniversalLogoutRevokeRegistryTokens,
    auth0Issuer: resolveOptional(base.auth0Issuer, edits.auth0Issuer),
    auth0ClientId: resolveOptional(base.auth0ClientId, edits.auth0ClientId),
    auth0TokenAuthMethod: resolveOptional(base.auth0TokenAuthMethod, edits.auth0TokenAuthMethod),
    auth0AllowedConnections: resolveOptional(
      base.auth0AllowedConnections,
      edits.auth0AllowedConnections,
    ),
    auth0BackchannelLogoutEnabled:
      edits.auth0BackchannelLogoutEnabled ?? base.auth0BackchannelLogoutEnabled,
  };
}

/**
 * Sets an optional string entry on `env` only when defined.
 */
function setOptionalEnv(env: Map<string, string>, key: string, value: string | undefined): void {
  if (value !== undefined) {
    env.set(key, value);
  }
}

/**
 * Builds an isolated environment map for Alchemy/Effect `ConfigProvider`.
 */
export function buildIsolatedEnvMap(settings: EffectiveSettings, suppliedSecrets: SuppliedSecrets) {
  const env = new Map<string, string>([
    ['LOG_LEVEL', settings.logLevel],
    ['REGISTRY_REQUIRE_AUTH', String(settings.registryRequireAuth)],
    ['DOCKER_REQUIRE_AUTH', String(settings.dockerRequireAuth)],
    ['DOCKER_ENABLE_DELETE', String(settings.dockerEnableDelete)],
    ['PRIVATE_NOT_FOUND_MODE', settings.privateNotFoundMode],
    ['OKTA_UNIVERSAL_LOGOUT_ENABLED', String(settings.oktaUniversalLogoutEnabled)],
    [
      'OKTA_UNIVERSAL_LOGOUT_REVOKE_REGISTRY_TOKENS',
      String(settings.oktaUniversalLogoutRevokeRegistryTokens),
    ],
    ['AUTH0_BACKCHANNEL_LOGOUT_ENABLED', String(settings.auth0BackchannelLogoutEnabled)],
  ]);

  const hasCustomDomain =
    settings.webDomain !== undefined ||
    settings.npmDomain !== undefined ||
    settings.dockerDomain !== undefined;

  setOptionalEnv(env, 'TARLANE_WEB_DOMAIN', settings.webDomain);
  setOptionalEnv(env, 'TARLANE_NPM_DOMAIN', settings.npmDomain);
  setOptionalEnv(env, 'TARLANE_DOCKER_DOMAIN', settings.dockerDomain);
  setOptionalEnv(env, 'TARLANE_DOMAIN_STAGE', hasCustomDomain ? settings.domainStage : undefined);
  setOptionalEnv(env, 'TARLANE_ADMIN_EMAIL', settings.adminEmail);
  setOptionalEnv(env, 'CLOUDFLARE_ACCOUNT_ID', settings.cloudflareAccountId);
  setOptionalEnv(
    env,
    'SESSION_IDLE_LIFETIME_SECONDS',
    settings.sessionIdleLifetimeSeconds === undefined
      ? undefined
      : String(settings.sessionIdleLifetimeSeconds),
  );
  setOptionalEnv(
    env,
    'SESSION_ABSOLUTE_LIFETIME_SECONDS',
    settings.sessionAbsoluteLifetimeSeconds === undefined
      ? undefined
      : String(settings.sessionAbsoluteLifetimeSeconds),
  );
  setOptionalEnv(env, 'GITHUB_CLIENT_ID', settings.githubClientId);
  setOptionalEnv(env, 'GOOGLE_CLIENT_ID', settings.googleClientId);
  setOptionalEnv(env, 'OKTA_ISSUER', settings.oktaIssuer);
  setOptionalEnv(env, 'OKTA_CLIENT_ID', settings.oktaClientId);
  setOptionalEnv(env, 'OKTA_TOKEN_AUTH_METHOD', settings.oktaTokenAuthMethod);
  setOptionalEnv(env, 'OKTA_UNIVERSAL_LOGOUT_ISSUER', settings.oktaUniversalLogoutIssuer);
  setOptionalEnv(env, 'AUTH0_ISSUER', settings.auth0Issuer);
  setOptionalEnv(env, 'AUTH0_CLIENT_ID', settings.auth0ClientId);
  setOptionalEnv(env, 'AUTH0_TOKEN_AUTH_METHOD', settings.auth0TokenAuthMethod);
  setOptionalEnv(env, 'AUTH0_ALLOWED_CONNECTIONS', settings.auth0AllowedConnections?.join(','));

  for (const [name, redacted] of suppliedSecrets.entries()) {
    const raw = Redacted.value(redacted);
    if (raw.trim().length > 0) {
      env.set(name, raw);
    }
  }

  return Object.fromEntries(env);
}

/**
 * Validated result from running `stack/config/settings.ts` against an isolated `ConfigProvider`.
 */
export interface ValidatedDeploymentSettings {
  /**
   * Validated `DeploySettings` returned by `settingsForStage`.
   */
  readonly deploySettings: DeploySettings;

  /**
   * Normalized non-secret settings snapshot.
   */
  readonly snapshot: EffectiveSettings;

  /**
   * Enabled login providers.
   */
  readonly enabledProviders: ReadonlyArray<LoginProviderId>;

  /**
   * Exact sorted list of operator secret names bound by these settings.
   */
  readonly requiredSecrets: ReadonlyArray<string>;

  /**
   * Non-fatal warnings emitted by `settingsForStage`.
   */
  readonly warnings: ReadonlyArray<string>;
}

/**
 * Rejects an Auth0 connection list that is empty or has a blank entry. The environment format can't
 * tell such a list from an unset one, which allows every connection of the tenant.
 */
const assertNoBlankConnections = Effect.fnUntraced(function* (
  settings: EffectiveSettings,
): Effect.fn.Return<void, CliOperatorError> {
  const connections = settings.auth0AllowedConnections;
  if (connections === undefined) {
    return undefined;
  }

  if (connections.length === 0 || connections.some((name) => name.trim().length === 0)) {
    return yield* new CliOperatorError({
      reason: 'validation_failed',
      message: '"auth0AllowedConnections" must name at least one connection and no blank entries.',
      guidance:
        'List the allowed connections (for example ["auth0", "samlp"]), or set the field to null ' +
        'to allow every connection. No Cloudflare resources were modified.',
    });
  }

  return undefined;
});

/**
 * Validates `settings` and `suppliedSecrets` for `stage` through the shared `settingsForStage`
 * validator in `stack/config/settings.ts`.
 */
export const validateDeploymentSettings = Effect.fn('Cli.validateDeploymentSettings')(function* (
  stage: string,
  settings: EffectiveSettings,
  suppliedSecrets: SuppliedSecrets,
): Effect.fn.Return<ValidatedDeploymentSettings, CliOperatorError> {
  yield* assertNoBlankConnections(settings);
  const env = buildIsolatedEnvMap(settings, suppliedSecrets);
  const warnings: Array<string> = [];
  const captureLogger = Logger.make(({ message }) => {
    warnings.push(String(message));
  });
  const validated = yield* settingsForStage(stage).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env)),
    Effect.provideService(Logger.CurrentLoggers, new Set([captureLogger])),
    Effect.mapError(
      (error) =>
        new CliOperatorError({
          reason: 'validation_failed',
          message: error.message,
          guidance: 'Fix the invalid setting(s) and retry. No Cloudflare resources were modified.',
        }),
    ),
  );
  if (validated.analyticsApiTokenConfigured && validated.cloudflareAccountId === undefined) {
    return yield* new CliOperatorError({
      reason: 'validation_failed',
      message:
        'ANALYTICS_API_TOKEN is enabled without cloudflareAccountId. Download counts need both.',
      guidance:
        `Set "cloudflareAccountId" in a --config file and run \`tarlane deploy --stage ${stage} --config <file>\` ` +
        '(or `tarlane configure` on the installed release). To leave download counts off instead, ' +
        'remove ANALYTICS_API_TOKEN from "enabledOptionalSecrets" for a new stage, or add it to ' +
        '"disabledOptionalSecrets" for an existing one. No Cloudflare resources were modified.',
    });
  }

  const hasCustomDomain =
    validated.webDomain !== undefined ||
    validated.npmDomain !== undefined ||
    validated.dockerDomain !== undefined;
  return {
    deploySettings: validated,
    snapshot: effectiveSettingsSnapshot(
      validated,
      hasCustomDomain ? (settings.domainStage ?? DEFAULT_DOMAIN_STAGE) : undefined,
    ),
    enabledProviders: enabledLoginProviders(validated),
    requiredSecrets: requiredSecretNames(validated),
    warnings,
  };
});

/**
 * Collects recognized Tarlane operator secrets from a raw process environment record, optionally
 * restricted to `allowedNames` so ambient environment variables never activate unrelated features.
 */
export function readSecretsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  allowedNames?: ReadonlySet<string>,
): Map<string, Redacted.Redacted> {
  const secrets = new Map<string, Redacted.Redacted>();
  for (const name of ALL_OPERATOR_SECRET_NAMES) {
    if (allowedNames !== undefined && !allowedNames.has(name)) {
      continue;
    }

    const raw = env[name];
    if (raw !== undefined && raw.trim().length > 0) {
      secrets.set(name, Redacted.make(raw.trim()));
    }
  }

  return secrets;
}

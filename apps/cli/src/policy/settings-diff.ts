import type { EffectiveSettings } from '../schemas.ts';

import { npmAudience } from '../stack/workers/bindings.ts';

/**
 * Exact OAuth/OIDC callback URLs for each supported dashboard login provider.
 */
interface ProviderCallbacks {
  /**
   * GitHub OAuth callback URL.
   */
  readonly github: string;

  /**
   * Google OAuth callback URL.
   */
  readonly google: string;

  /**
   * Okta OIDC callback URL.
   */
  readonly okta: string;

  /**
   * Auth0 OIDC callback URL.
   */
  readonly auth0: string;
}

/**
 * One field-level change in a non-secret configuration diff.
 */
interface SettingDiffEntry {
  /**
   * Changed setting key.
   */
  readonly field: string;

  /**
   * Previous formatted value.
   */
  readonly before: string;

  /**
   * Next formatted value.
   */
  readonly after: string;
}

/**
 * Non-secret settings diff plus high-impact operational notices.
 */
export interface SettingsDiffResult {
  /**
   * Changed non-secret settings.
   */
  readonly changes: ReadonlyArray<SettingDiffEntry>;

  /**
   * High-impact operational notices (for example OIDC audience or OAuth callback changes).
   */
  readonly impactNotices: ReadonlyArray<string>;
}

/**
 * Ordered list of non-secret setting keys inspected when computing a configuration diff.
 */
const SETTING_DIFF_KEYS: ReadonlyArray<keyof EffectiveSettings> = [
  'adminEmail',
  'auth0AllowedConnections',
  'auth0BackchannelLogoutEnabled',
  'auth0ClientId',
  'auth0Issuer',
  'auth0TokenAuthMethod',
  'cloudflareAccountId',
  'dockerDomain',
  'dockerEnableDelete',
  'dockerRequireAuth',
  'domainStage',
  'githubClientId',
  'googleClientId',
  'logLevel',
  'npmDomain',
  'oktaClientId',
  'oktaIssuer',
  'oktaTokenAuthMethod',
  'oktaUniversalLogoutEnabled',
  'oktaUniversalLogoutIssuer',
  'oktaUniversalLogoutRevokeRegistryTokens',
  'privateNotFoundMode',
  'registryRequireAuth',
  'sessionAbsoluteLifetimeSeconds',
  'sessionIdleLifetimeSeconds',
  'webDomain',
];

/**
 * Computes exact OAuth/OIDC callback URLs for a dashboard base URL or custom hostname.
 */
export function providerCallbackUrls(webOriginOrHost: string): ProviderCallbacks {
  const origin =
    webOriginOrHost.startsWith('https://') || webOriginOrHost.startsWith('http://')
      ? webOriginOrHost.replace(/(?<!\/)\/+$/u, '')
      : `https://${webOriginOrHost.replace(/(?<!\/)\/+$/u, '')}`;
  return {
    okta: `${origin}/api/auth/okta/callback`,
    auth0: `${origin}/api/auth/auth0/callback`,
    github: `${origin}/api/auth/github/callback`,
    google: `${origin}/api/auth/google/callback`,
  };
}

/**
 * Formats a non-secret setting value for human-readable diff output.
 */
function formatSettingValue(value: EffectiveSettings[keyof EffectiveSettings]): string {
  if (value === undefined) {
    return '(unset)';
  }

  if (Array.isArray(value)) {
    return value.join(',');
  }

  return typeof value === 'string' ? value : String(value);
}

/**
 * Computes the non-secret diff and operational impact callouts between `before` and `after`.
 */
export function diffEffectiveSettings(
  before: EffectiveSettings,
  after: EffectiveSettings,
): SettingsDiffResult {
  const changes: Array<SettingDiffEntry> = [];
  for (const key of SETTING_DIFF_KEYS) {
    const prev = formatSettingValue(before[key]);
    const next = formatSettingValue(after[key]);
    if (prev !== next) {
      changes.push({ field: key, before: prev, after: next });
    }
  }

  const impactNotices: Array<string> = [];
  if (before.npmDomain !== after.npmDomain) {
    const oldAud =
      before.npmDomain === undefined ? 'npm:<workers.dev host>' : npmAudience(before.npmDomain);
    const newAud =
      after.npmDomain === undefined ? 'npm:<workers.dev host>' : npmAudience(after.npmDomain);
    impactNotices.push(
      `npm hostname change (${before.npmDomain ?? 'workers.dev'} -> ${after.npmDomain ?? 'workers.dev'}) ` +
        `changes OIDC audience from "${oldAud}" to "${newAud}". Existing CI/CD trusted publishing ` +
        'workloads must be updated to match the new audience.',
    );
  }

  if (before.webDomain !== after.webDomain) {
    const targetHost = after.webDomain ?? '<dashboard-workers-dev-host>';
    const callbacks = providerCallbackUrls(targetHost);
    impactNotices.push(
      `Dashboard hostname change (${before.webDomain ?? 'workers.dev'} -> ${after.webDomain ?? 'workers.dev'}) ` +
        'changes OAuth/OIDC callback URLs and can lock out dashboard sign-in until updated at ' +
        `your identity provider(s): GitHub=${callbacks.github}, Google=${callbacks.google}, ` +
        `Okta=${callbacks.okta}, Auth0=${callbacks.auth0}.`,
    );
  }

  return { changes, impactNotices };
}

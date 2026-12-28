import { env as cloudflareEnv } from 'cloudflare:workers';

/**
 * Cloudflare Worker environment bindings required by the web server.
 */
export interface Env {
  /**
   * Minimum severity for structured Worker logs.
   */
  LOG_LEVEL?: string;

  /**
   * D1 database binding.
   */
  DB: D1Database;

  /**
   * R2 bucket containing npm tarball artifacts.
   */
  BUCKET: R2Bucket;

  /**
   * Public origin used for absolute application URLs.
   */
  APP_PUBLIC_URL: string;

  /**
   * Public npm registry origin shown in dashboard setup instructions.
   */
  NPM_REGISTRY_PUBLIC_URL?: string;

  /**
   * Public Docker registry origin shown in dashboard setup instructions.
   */
  DOCKER_REGISTRY_PUBLIC_URL?: string;

  /**
   * Enables dashboard Docker manifest and tag delete controls when set to true.
   */
  DOCKER_ENABLE_DELETE?: string;

  /**
   * Expected OIDC audience stored for trusted publisher rules.
   */
  OIDC_AUDIENCE: string;

  /**
   * Session lifetime in seconds regardless of activity.
   */
  SESSION_ABSOLUTE_LIFETIME_SECONDS?: string;

  /**
   * Session lifetime in seconds after the most recent activity.
   */
  SESSION_IDLE_LIFETIME_SECONDS?: string;

  /**
   * Secret used to seal dashboard session cookies.
   */
  SESSION_SECRET: string;

  /**
   * Google OAuth client identifier.
   */
  GOOGLE_CLIENT_ID: string;

  /**
   * Google OAuth client secret.
   */
  GOOGLE_CLIENT_SECRET: string;

  /**
   * GitHub OAuth client identifier.
   */
  GITHUB_CLIENT_ID: string;

  /**
   * GitHub OAuth client secret.
   */
  GITHUB_CLIENT_SECRET: string;

  /**
   * Okta issuer URL (organization or custom authorization server).
   */
  OKTA_ISSUER: string;

  /**
   * Okta OIDC application client identifier.
   */
  OKTA_CLIENT_ID: string;

  /**
   * Okta OIDC application client secret.
   */
  OKTA_CLIENT_SECRET: string;

  /**
   * Auth0 issuer URL (tenant or custom domain, with a trailing slash).
   */
  AUTH0_ISSUER: string;

  /**
   * Auth0 application client identifier.
   */
  AUTH0_CLIENT_ID: string;

  /**
   * Auth0 application client secret.
   */
  AUTH0_CLIENT_SECRET: string;

  /**
   * Optional Okta token endpoint client authentication override (`client_secret_basic` or
   * `client_secret_post`).
   */
  OKTA_TOKEN_AUTH_METHOD?: string;

  /**
   * Optional Auth0 token endpoint client authentication override (`client_secret_basic` or
   * `client_secret_post`).
   */
  AUTH0_TOKEN_AUTH_METHOD?: string;

  /**
   * Optional comma-separated Auth0 connection strategies allowed to sign in, matched against the
   * `sub` prefix before the `|`.
   */
  AUTH0_ALLOWED_CONNECTIONS?: string;

  /**
   * Enables the Auth0 back-channel logout endpoint when set to true.
   */
  AUTH0_BACKCHANNEL_LOGOUT_ENABLED?: string;

  /**
   * Enables the Okta Universal Logout endpoint when set to true.
   */
  OKTA_UNIVERSAL_LOGOUT_ENABLED?: string;

  /**
   * Optional Okta org issuer that signs Universal Logout requests; defaults to the origin of
   * `OKTA_ISSUER`.
   */
  OKTA_UNIVERSAL_LOGOUT_ISSUER?: string;

  /**
   * Also revoke the user's npm tokens and Docker credentials on Okta Universal Logout when set to
   * true.
   */
  OKTA_UNIVERSAL_LOGOUT_REVOKE_REGISTRY_TOKENS?: string;

  /**
   * Cloudflare account id for Analytics Engine download queries.
   */
  CLOUDFLARE_ACCOUNT_ID?: string;

  /**
   * API token with Account Analytics read access for download queries.
   */
  ANALYTICS_API_TOKEN?: string;

  /**
   * Analytics Engine dataset the npm registry writes downloads to.
   */
  DOWNLOADS_DATASET?: string;

  /**
   * Optional GitHub token for resolving repository ids of private repositories when creating GitHub
   * trusted publishers.
   */
  TRUSTED_PUBLISHING_GITHUB_TOKEN?: string;

  /**
   * Optional GitLab token for resolving project ids of private projects when creating GitLab
   * trusted publishers.
   */
  TRUSTED_PUBLISHING_GITLAB_TOKEN?: string;
}

/**
 * Optional string environment keys omitted when blank.
 */
type OptionalStringEnvKey =
  | 'OKTA_TOKEN_AUTH_METHOD'
  | 'AUTH0_TOKEN_AUTH_METHOD'
  | 'AUTH0_ALLOWED_CONNECTIONS'
  | 'AUTH0_BACKCHANNEL_LOGOUT_ENABLED'
  | 'OKTA_UNIVERSAL_LOGOUT_ENABLED'
  | 'OKTA_UNIVERSAL_LOGOUT_ISSUER'
  | 'OKTA_UNIVERSAL_LOGOUT_REVOKE_REGISTRY_TOKENS'
  | 'TRUSTED_PUBLISHING_GITHUB_TOKEN'
  | 'TRUSTED_PUBLISHING_GITLAB_TOKEN';

/**
 * Optional Worker binding keys passed through when present as strings.
 */
type PassthroughBindingKey = 'CLOUDFLARE_ACCOUNT_ID' | 'ANALYTICS_API_TOKEN' | 'DOWNLOADS_DATASET';

/**
 * Returns the typed Cloudflare Worker environment.
 */
export function getEnv(): Env {
  const bindings = new Map<string, unknown>(Object.entries(cloudflareEnv));
  const env: Env = {
    DB: cloudflareEnv.DB,
    BUCKET: cloudflareEnv.BUCKET,
    LOG_LEVEL: stringEnv('LOG_LEVEL', readBinding(bindings, 'LOG_LEVEL')),
    APP_PUBLIC_URL: stringEnv('APP_PUBLIC_URL', readBinding(bindings, 'APP_PUBLIC_URL')),
    NPM_REGISTRY_PUBLIC_URL: stringEnv(
      'NPM_REGISTRY_PUBLIC_URL',
      readBinding(bindings, 'NPM_REGISTRY_PUBLIC_URL'),
    ),
    DOCKER_REGISTRY_PUBLIC_URL: stringEnv(
      'DOCKER_REGISTRY_PUBLIC_URL',
      readBinding(bindings, 'DOCKER_REGISTRY_PUBLIC_URL'),
    ),
    DOCKER_ENABLE_DELETE: stringEnv(
      'DOCKER_ENABLE_DELETE',
      readBinding(bindings, 'DOCKER_ENABLE_DELETE'),
    ),
    OIDC_AUDIENCE: stringEnv('OIDC_AUDIENCE', readBinding(bindings, 'OIDC_AUDIENCE')),
    SESSION_ABSOLUTE_LIFETIME_SECONDS: stringEnv(
      'SESSION_ABSOLUTE_LIFETIME_SECONDS',
      readBinding(bindings, 'SESSION_ABSOLUTE_LIFETIME_SECONDS'),
    ),
    SESSION_IDLE_LIFETIME_SECONDS: stringEnv(
      'SESSION_IDLE_LIFETIME_SECONDS',
      readBinding(bindings, 'SESSION_IDLE_LIFETIME_SECONDS'),
    ),
    SESSION_SECRET: stringEnv('SESSION_SECRET', readBinding(bindings, 'SESSION_SECRET')),
    GOOGLE_CLIENT_ID: stringEnv('GOOGLE_CLIENT_ID', readBinding(bindings, 'GOOGLE_CLIENT_ID')),
    GOOGLE_CLIENT_SECRET: stringEnv(
      'GOOGLE_CLIENT_SECRET',
      readBinding(bindings, 'GOOGLE_CLIENT_SECRET'),
    ),
    GITHUB_CLIENT_ID: stringEnv('GITHUB_CLIENT_ID', readBinding(bindings, 'GITHUB_CLIENT_ID')),
    GITHUB_CLIENT_SECRET: stringEnv(
      'GITHUB_CLIENT_SECRET',
      readBinding(bindings, 'GITHUB_CLIENT_SECRET'),
    ),
    OKTA_ISSUER: stringEnv('OKTA_ISSUER', readBinding(bindings, 'OKTA_ISSUER')),
    OKTA_CLIENT_ID: stringEnv('OKTA_CLIENT_ID', readBinding(bindings, 'OKTA_CLIENT_ID')),
    OKTA_CLIENT_SECRET: stringEnv(
      'OKTA_CLIENT_SECRET',
      readBinding(bindings, 'OKTA_CLIENT_SECRET'),
    ),
    AUTH0_ISSUER: stringEnv('AUTH0_ISSUER', readBinding(bindings, 'AUTH0_ISSUER')),
    AUTH0_CLIENT_ID: stringEnv('AUTH0_CLIENT_ID', readBinding(bindings, 'AUTH0_CLIENT_ID')),
    AUTH0_CLIENT_SECRET: stringEnv(
      'AUTH0_CLIENT_SECRET',
      readBinding(bindings, 'AUTH0_CLIENT_SECRET'),
    ),
  };

  for (const key of [
    'CLOUDFLARE_ACCOUNT_ID',
    'ANALYTICS_API_TOKEN',
    'DOWNLOADS_DATASET',
  ] satisfies ReadonlyArray<PassthroughBindingKey>) {
    const value = readBinding(bindings, key);
    if (value !== undefined) {
      env[key] = value;
    }
  }

  for (const key of [
    'OKTA_TOKEN_AUTH_METHOD',
    'AUTH0_TOKEN_AUTH_METHOD',
    'AUTH0_ALLOWED_CONNECTIONS',
    'AUTH0_BACKCHANNEL_LOGOUT_ENABLED',
    'OKTA_UNIVERSAL_LOGOUT_ENABLED',
    'OKTA_UNIVERSAL_LOGOUT_ISSUER',
    'OKTA_UNIVERSAL_LOGOUT_REVOKE_REGISTRY_TOKENS',
    'TRUSTED_PUBLISHING_GITHUB_TOKEN',
    'TRUSTED_PUBLISHING_GITLAB_TOKEN',
  ] satisfies ReadonlyArray<OptionalStringEnvKey>) {
    const value = stringEnv(key, readBinding(bindings, key)).trim();
    if (value !== '') {
      env[key] = value;
    }
  }

  return env;
}

/**
 * Reads a string value from the Worker binding map when present.
 */
function readBinding(bindings: ReadonlyMap<string, unknown>, name: string): string | undefined {
  const value = bindings.get(name);
  return typeof value === 'string' ? value : undefined;
}

/**
 * Reads string configuration from process env before falling back to Worker bindings.
 */
function stringEnv(name: keyof NodeJS.ProcessEnv, fallback: string | undefined): string {
  const value = process.env[name];
  return value?.trim() === '' || value === undefined ? (fallback ?? '') : value;
}

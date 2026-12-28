import { Context, Layer, Option, Redacted } from 'effect';

import type { OidcProviderConfig } from '../auth/oidc.server.ts';
import type { Env } from '../env.server.ts';

import { getOidcProvider } from '../auth/oidc-providers.server.ts';
import {
  sessionAbsoluteLifetimeSeconds,
  sessionIdleLifetimeSeconds,
} from '../auth/session-lifetimes.server.ts';

/**
 * OAuth client credentials of a provider whose id and secret are both set.
 */
type OAuthClientConfig = {
  /**
   * OAuth client identifier, as configured.
   */
  readonly clientId: string;

  /**
   * OAuth client secret, never logged.
   */
  readonly clientSecret: Redacted.Redacted;
};

/**
 * Analytics Engine credentials used for download statistics.
 */
type AnalyticsConfig = {
  /**
   * Cloudflare account that owns the dataset.
   */
  readonly accountId: string;

  /**
   * API token with Account Analytics read access, never logged.
   */
  readonly apiToken: Redacted.Redacted;

  /**
   * Dataset the npm registry writes downloads to.
   */
  readonly dataset: string;
};

/**
 * Typed, validated view of the dashboard configuration.
 */
export type WebSettings = {
  /**
   * Raw environment for helpers that still take `Env`.
   */
  readonly env: Env;

  /**
   * Public origin used for absolute application URLs.
   */
  readonly appPublicUrl: string;

  /**
   * Public npm registry origin, when configured and not blank.
   */
  readonly npmRegistryPublicUrl: Option.Option<string>;

  /**
   * Public Docker registry origin, when configured and not blank.
   */
  readonly dockerRegistryPublicUrl: Option.Option<string>;

  /**
   * Whether dashboard Docker delete controls are enabled. `DOCKER_ENABLE_DELETE` must be exactly
   * `true`.
   */
  readonly dockerDeleteEnabled: boolean;

  /**
   * Expected OIDC audience stored for trusted publisher rules.
   */
  readonly oidcAudience: string;

  /**
   * Dashboard session settings.
   */
  readonly session: {
    /**
     * Secret that signs the session cookie and seals OAuth state. Its length is checked when a
     * session is used.
     */
    readonly secret: Redacted.Redacted;

    /**
     * Idle lifetime in seconds; invalid values fall back to the default.
     */
    readonly idleLifetimeSeconds: number;

    /**
     * Absolute lifetime in seconds; invalid values fall back to the default.
     */
    readonly absoluteLifetimeSeconds: number;
  };

  /**
   * Google sign-in credentials, when both id and secret are set.
   */
  readonly google: Option.Option<OAuthClientConfig>;

  /**
   * GitHub sign-in credentials, when both id and secret are set.
   */
  readonly github: Option.Option<OAuthClientConfig>;

  /**
   * Okta sign-in settings, when fully and validly configured.
   */
  readonly okta: Option.Option<OidcProviderConfig>;

  /**
   * Auth0 sign-in settings, when fully and validly configured.
   */
  readonly auth0: Option.Option<OidcProviderConfig>;

  /**
   * Identity-provider initiated logout flags, as configured.
   */
  readonly idpLogout: {
    /**
     * Whether the Auth0 back-channel logout endpoint is enabled.
     */
    readonly auth0BackchannelEnabled: boolean;

    /**
     * Whether the Okta Universal Logout endpoint is enabled.
     */
    readonly oktaUniversalLogoutEnabled: boolean;

    /**
     * Explicit Okta org issuer that signs Universal Logout requests, when set.
     */
    readonly oktaUniversalLogoutIssuer: Option.Option<string>;

    /**
     * Whether Universal Logout also revokes registry tokens.
     */
    readonly oktaRevokeRegistryTokens: boolean;
  };

  /**
   * Analytics Engine credentials, when all three variables are set.
   */
  readonly analytics: Option.Option<AnalyticsConfig>;

  /**
   * Tokens used to resolve ids of private repositories for trusted publishers.
   */
  readonly trustedPublishing: {
    /**
     * Optional GitHub token, never logged.
     */
    readonly githubToken: Option.Option<Redacted.Redacted>;

    /**
     * Optional GitLab token, never logged.
     */
    readonly gitlabToken: Option.Option<Redacted.Redacted>;
  };
};

/**
 * Dashboard configuration service.
 */
export class WebConfig extends Context.Service<WebConfig, WebSettings>()('@tarlane/web/WebConfig') {
  /**
   * Builds the config from a raw environment record. Parsing is synchronous and pure, so building
   * the layer never performs I/O.
   */
  static layerFromEnv(env: Env): Layer.Layer<WebConfig> {
    return Layer.sync(WebConfig, () => WebConfig.of(parseWebConfig(env)));
  }
}

/**
 * Parses the raw environment into typed settings, reusing the pure parsers that already define the
 * fallback semantics.
 */
export function parseWebConfig(env: Env): WebSettings {
  return {
    env,
    appPublicUrl: env.APP_PUBLIC_URL,
    npmRegistryPublicUrl: nonBlank(env.NPM_REGISTRY_PUBLIC_URL),
    dockerRegistryPublicUrl: nonBlank(env.DOCKER_REGISTRY_PUBLIC_URL),
    dockerDeleteEnabled: env.DOCKER_ENABLE_DELETE === 'true',
    oidcAudience: env.OIDC_AUDIENCE,
    session: {
      secret: Redacted.make(env.SESSION_SECRET),
      idleLifetimeSeconds: sessionIdleLifetimeSeconds(env),
      absoluteLifetimeSeconds: sessionAbsoluteLifetimeSeconds(env),
    },
    google: oauthClient(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET),
    github: oauthClient(env.GITHUB_CLIENT_ID, env.GITHUB_CLIENT_SECRET),
    okta: Option.fromNullishOr(getOidcProvider(env, 'okta')),
    auth0: Option.fromNullishOr(getOidcProvider(env, 'auth0')),
    idpLogout: {
      auth0BackchannelEnabled: isFlagEnabled(env.AUTH0_BACKCHANNEL_LOGOUT_ENABLED),
      oktaUniversalLogoutEnabled: isFlagEnabled(env.OKTA_UNIVERSAL_LOGOUT_ENABLED),
      oktaUniversalLogoutIssuer: nonBlank(env.OKTA_UNIVERSAL_LOGOUT_ISSUER),
      oktaRevokeRegistryTokens: isFlagEnabled(env.OKTA_UNIVERSAL_LOGOUT_REVOKE_REGISTRY_TOKENS),
    },
    analytics: analytics(env),
    trustedPublishing: {
      githubToken: redactedNonBlank(env.TRUSTED_PUBLISHING_GITHUB_TOKEN),
      gitlabToken: redactedNonBlank(env.TRUSTED_PUBLISHING_GITLAB_TOKEN),
    },
  };
}

/**
 * Whether a boolean environment flag is set to `true`, ignoring case and surrounding whitespace.
 * Same rule as the identity-provider logout flags.
 */
function isFlagEnabled(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === 'true';
}

/**
 * Wraps a value that is neither unset nor blank, trimmed.
 */
function nonBlank(value: string | undefined): Option.Option<string> {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? Option.none() : Option.some(trimmed);
}

/**
 * Wraps a secret that is neither unset nor blank, trimmed.
 */
function redactedNonBlank(value: string | undefined): Option.Option<Redacted.Redacted> {
  return Option.map(nonBlank(value), Redacted.make);
}

/**
 * Credentials of an OAuth provider; absent unless both parts are non-blank. The values are kept
 * exactly as configured.
 */
function oauthClient(
  clientId: string | undefined,
  clientSecret: string | undefined,
): Option.Option<OAuthClientConfig> {
  if (!isSetValue(clientId) || !isSetValue(clientSecret)) {
    return Option.none();
  }

  return Option.some({ clientId, clientSecret: Redacted.make(clientSecret) });
}

/**
 * Whether a value is present and contains something other than whitespace.
 */
function isSetValue(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== '';
}

/**
 * Analytics credentials; absent unless the account, token and dataset are all set.
 */
function analytics(env: Env): Option.Option<AnalyticsConfig> {
  if (!env.CLOUDFLARE_ACCOUNT_ID || !env.ANALYTICS_API_TOKEN || !env.DOWNLOADS_DATASET) {
    return Option.none();
  }

  return Option.some({
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    apiToken: Redacted.make(env.ANALYTICS_API_TOKEN),
    dataset: env.DOWNLOADS_DATASET,
  });
}

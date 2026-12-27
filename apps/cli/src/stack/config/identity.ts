import { Config } from 'effect';

import {
  booleanSetting,
  optionalSetting,
  secretConfigured,
  settingFailure,
  TRAILING_SLASHES_PATTERN,
} from './values.ts';

/**
 * Matches one Auth0 connection strategy name: lowercase letters, digits and hyphens.
 */
const CONNECTION_NAME_PATTERN = /^[a-z0-9-]+$/u;

/**
 * Matches a URL that already names its scheme, such as `https://`.
 */
const URL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//iu;

/**
 * Token endpoint client authentication methods for client secrets.
 */
type TokenAuthMethod = 'client_secret_basic' | 'client_secret_post';

/**
 * Reads an optional token endpoint authentication method, failing with a `ConfigError` that names
 * the variable for any other value.
 */
function tokenAuthMethodSetting(name: string): Config.Config<TokenAuthMethod | undefined> {
  return optionalSetting(name).pipe(
    Config.flatMap((value) =>
      value === undefined || value === 'client_secret_basic' || value === 'client_secret_post'
        ? Config.succeed<TokenAuthMethod | undefined>(value)
        : settingFailure(`${name} must be "client_secret_basic" or "client_secret_post"`),
    ),
  );
}

/**
 * Reads an optional comma-separated list of lowercase Auth0 connection strategies (`[a-z0-9-]+`),
 * failing with a `ConfigError` that names the variable for an empty token or any other character.
 */
function connectionListSetting(name: string): Config.Config<ReadonlyArray<string> | undefined> {
  return optionalSetting(name).pipe(
    Config.flatMap((value) => {
      if (value === undefined) {
        return Config.succeed<ReadonlyArray<string> | undefined>(undefined);
      }

      const tokens = value.split(',').map((token) => token.trim().toLowerCase());
      return tokens.every((token) => CONNECTION_NAME_PATTERN.test(token))
        ? Config.succeed<ReadonlyArray<string> | undefined>(tokens)
        : settingFailure(
            `${name} must be a comma-separated list of connection names using a-z, 0-9 and ` +
              `"-"`,
          );
    }),
  );
}

/**
 * Check the same secret Alchemy will bind before it starts creating resources.
 */
function oauthClientId(prefix: string): Config.Config<string | undefined> {
  const name = `${prefix}_CLIENT_ID`;
  const secret = `${prefix}_CLIENT_SECRET`;
  return Config.all([optionalSetting(name), secretConfigured(secret)]).pipe(
    Config.flatMap(([id, configured]) =>
      id === undefined || configured
        ? Config.succeed(id)
        : settingFailure(`${secret} is required when ${name} is set`),
    ),
  );
}

/**
 * Issuer and client id of an OIDC login provider; both are undefined when the provider is disabled.
 */
type OidcSetting = {
  /**
   * Normalized https issuer URL.
   */
  readonly issuer: string | undefined;

  /**
   * OIDC client id.
   */
  readonly clientId: string | undefined;
};

/**
 * Parses an issuer setting into an https URL, accepting a bare domain. Returns undefined when the
 * value is blank, not a URL, not https, uses a non-default port, or carries a query, a fragment or
 * credentials. The dashboard only fetches issuers on the default https port, so a deploy with
 * another port would ship with that provider disabled.
 */
function httpsIssuerUrl(value: string): URL | undefined {
  try {
    const url = new URL(URL_SCHEME_PATTERN.test(value) ? value : `https://${value}`);
    const hasNoCredentials = url.username === '' && url.password === '';
    const hasNoQueryOrFragment =
      url.search === '' && url.hash === '' && !value.includes('?') && !value.includes('#');
    const isPlain = url.port === '' && hasNoCredentials && hasNoQueryOrFragment;
    return url.protocol === 'https:' && url.hostname !== '' && isPlain ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Normalizes an Okta issuer: bare domains become `https://<domain>` and trailing slashes are
 * removed.
 */
function normalizeOktaIssuer(url: URL): string {
  return `${url.origin}${url.pathname.replace(TRAILING_SLASHES_PATTERN, '')}`;
}

/**
 * Normalizes an Auth0 issuer: bare domains become `https://<domain>/` and the issuer always ends
 * with a single trailing slash.
 */
function normalizeAuth0Issuer(url: URL): string {
  return `${url.origin}${url.pathname.replace(TRAILING_SLASHES_PATTERN, '')}/`;
}

/**
 * Reads an optional Okta org issuer setting, failing with a `ConfigError` that names the variable
 * when it is not an https URL or a domain name.
 */
function oktaIssuerSetting(name: string): Config.Config<string | undefined> {
  return optionalSetting(name).pipe(
    Config.flatMap((value) => {
      if (value === undefined) {
        return Config.succeed<string | undefined>(undefined);
      }

      const url = httpsIssuerUrl(value);
      return url === undefined
        ? settingFailure(`${name} must be an https URL or a domain name`)
        : Config.succeed<string | undefined>(normalizeOktaIssuer(url));
    }),
  );
}

/**
 * Reads an OIDC provider's issuer, client id and client secret presence.
 *
 * The provider is disabled when none of issuer and client id are set. Setting only one of them, a
 * non-https issuer, or no client secret fails with a `ConfigError` naming the variables.
 */
function oidcProviderSetting(
  prefix: string,
  normalizeIssuer: (url: URL) => string,
): Config.Config<OidcSetting> {
  const issuerName = `${prefix}_ISSUER`;
  const clientIdName = `${prefix}_CLIENT_ID`;
  const clientSecretName = `${prefix}_CLIENT_SECRET`;
  return Config.all({
    issuer: optionalSetting(issuerName),
    clientId: optionalSetting(clientIdName),
    secretConfigured: secretConfigured(clientSecretName),
  }).pipe(
    Config.flatMap(({ issuer, clientId, secretConfigured: hasSecret }) => {
      if (issuer === undefined && clientId === undefined) {
        return Config.succeed<OidcSetting>({ issuer: undefined, clientId: undefined });
      }

      if (issuer === undefined || clientId === undefined) {
        return settingFailure(`${issuerName} and ${clientIdName} must be set together`);
      }

      const url = httpsIssuerUrl(issuer);
      if (url === undefined) {
        return settingFailure(`${issuerName} must be an https URL or a domain name`);
      }

      if (!hasSecret) {
        return settingFailure(
          `${clientSecretName} is required when ${issuerName} and ${clientIdName} are set`,
        );
      }

      return Config.succeed<OidcSetting>({ issuer: normalizeIssuer(url), clientId });
    }),
  );
}

/**
 * OAuth and OIDC settings shared by deployment validation and dashboard bindings. Only record
 * whether a client secret is present. The Worker bindings read its redacted value.
 */
export const identitySettings = {
  /**
   * GitHub OAuth client id; GitHub login is enabled when set.
   */
  githubClientId: oauthClientId('GITHUB'),

  /**
   * Google OAuth client id; Google login is enabled when set.
   */
  googleClientId: oauthClientId('GOOGLE'),

  /**
   * Okta issuer and client ID. Custom authorization servers keep their path.
   */
  okta: oidcProviderSetting('OKTA', normalizeOktaIssuer),

  /**
   * Auth0 issuer and client ID. The normalized issuer always ends in a slash.
   */
  auth0: oidcProviderSetting('AUTH0', normalizeAuth0Issuer),

  /**
   * Okta token endpoint client authentication override; the dashboard uses `client_secret_basic`
   * for Okta when unset.
   */
  oktaTokenAuthMethod: tokenAuthMethodSetting('OKTA_TOKEN_AUTH_METHOD'),

  /**
   * Auth0 token endpoint client authentication override; the dashboard uses `client_secret_post`
   * for Auth0 when unset.
   */
  auth0TokenAuthMethod: tokenAuthMethodSetting('AUTH0_TOKEN_AUTH_METHOD'),

  /**
   * Auth0 connection strategies allowed to sign in, matched against the `sub` prefix before the
   * `|`; every connection is allowed when unset.
   */
  auth0AllowedConnections: connectionListSetting('AUTH0_ALLOWED_CONNECTIONS'),

  /**
   * Whether the Auth0 OpenID Connect Back-Channel Logout endpoint is enabled.
   */
  auth0BackchannelLogoutEnabled: booleanSetting('AUTH0_BACKCHANNEL_LOGOUT_ENABLED', false),

  /**
   * Whether the Okta Universal Logout (Global Token Revocation) endpoint is enabled.
   */
  oktaUniversalLogoutEnabled: booleanSetting('OKTA_UNIVERSAL_LOGOUT_ENABLED', false),

  /**
   * Okta org issuer that signs Universal Logout requests; the dashboard uses the origin of
   * `oktaIssuer` when unset.
   */
  oktaUniversalLogoutIssuer: oktaIssuerSetting('OKTA_UNIVERSAL_LOGOUT_ISSUER'),

  /**
   * Whether Okta Universal Logout also revokes the user's npm tokens and Docker credentials.
   */
  oktaUniversalLogoutRevokeRegistryTokens: booleanSetting(
    'OKTA_UNIVERSAL_LOGOUT_REVOKE_REGISTRY_TOKENS',
    false,
  ),
};

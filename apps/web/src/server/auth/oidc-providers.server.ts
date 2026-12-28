import { Redacted } from 'effect';

import type { Env } from '../env.server.ts';
import type { OidcProviderConfig, OidcTokenAuthMethod } from './oidc.server.ts';

import { sessionAbsoluteLifetimeSeconds } from './session-lifetimes.server.ts';

/**
 * Dashboard sign-in providers built on the generic OIDC core.
 */
export type OidcProviderId = 'okta' | 'auth0';

/**
 * Scopes requested from every OIDC provider.
 */
const oidcScopes = ['openid', 'email', 'profile'] as const;

/**
 * Token endpoint defaults shared by the login handler and setup view.
 */
export function defaultTokenAuthMethod(id: OidcProviderId): OidcTokenAuthMethod {
  return id === 'okta' ? 'client_secret_basic' : 'client_secret_post';
}

/**
 * Matches the trailing slashes that issuer normalization removes.
 */
const TRAILING_SLASHES_PATTERN = /\/+$/;

/**
 * Matches an explicit URL scheme such as `https://`.
 */
const URL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * Matches one Auth0 connection name in the allowlist: lowercase letters, digits and hyphens.
 */
const CONNECTION_NAME_PATTERN = /^[a-z0-9-]+$/u;

/**
 * Normalizes an Okta issuer: a bare domain becomes `https://<domain>`, and trailing slashes are
 * removed. Returns null for blank or non-https values.
 */
export function normalizeOktaIssuer(value: string): string | null {
  const url = parseHttpsUrl(value);
  return url === null ? null : `${url.origin}${url.pathname.replace(TRAILING_SLASHES_PATTERN, '')}`;
}

/**
 * Normalizes an Auth0 issuer: a bare domain becomes `https://<domain>/`, and the issuer always ends
 * with exactly one trailing slash. Returns null for blank or non-https values.
 */
export function normalizeAuth0Issuer(value: string): string | null {
  const url = parseHttpsUrl(value);
  return url === null
    ? null
    : `${url.origin}${url.pathname.replace(TRAILING_SLASHES_PATTERN, '')}/`;
}

/**
 * Provider configuration as parsed from the environment, with the client secret still a plain
 * string.
 */
export type ParsedOidcProviderConfig = Omit<OidcProviderConfig, 'clientSecret'> & {
  /**
   * OIDC client secret as configured, trimmed.
   */
  clientSecret: string;
};

/**
 * Returns the complete configuration for an OIDC provider with its client secret held as
 * `Redacted`, or null when the provider is not fully or validly configured.
 */
export function getOidcProvider(env: Env, id: OidcProviderId): OidcProviderConfig | null {
  const parsed = getOidcProviderConfig(env, id);
  return parsed === null ? null : { ...parsed, clientSecret: Redacted.make(parsed.clientSecret) };
}

/**
 * Returns the complete configuration for an OIDC provider, or null when the provider is not fully
 * or validly configured.
 */
export function getOidcProviderConfig(
  env: Env,
  id: OidcProviderId,
): ParsedOidcProviderConfig | null {
  const raw =
    id === 'okta'
      ? {
          issuer: env.OKTA_ISSUER,
          clientId: env.OKTA_CLIENT_ID,
          clientSecret: env.OKTA_CLIENT_SECRET,
          tokenAuthMethod: env.OKTA_TOKEN_AUTH_METHOD,
          allowedConnections: undefined,
        }
      : {
          issuer: env.AUTH0_ISSUER,
          clientId: env.AUTH0_CLIENT_ID,
          clientSecret: env.AUTH0_CLIENT_SECRET,
          tokenAuthMethod: env.AUTH0_TOKEN_AUTH_METHOD,
          allowedConnections: env.AUTH0_ALLOWED_CONNECTIONS,
        };
  const issuer = id === 'okta' ? normalizeOktaIssuer(raw.issuer) : normalizeAuth0Issuer(raw.issuer);
  const clientId = raw.clientId.trim();
  const clientSecret = raw.clientSecret.trim();
  const tokenAuthMethod = parseTokenAuthMethod(raw.tokenAuthMethod, defaultTokenAuthMethod(id));
  const allowedConnections = parseAllowedConnections(raw.allowedConnections);
  if (
    issuer === null ||
    clientId === '' ||
    clientSecret === '' ||
    tokenAuthMethod === null ||
    allowedConnections === null
  ) {
    return null;
  }

  return {
    id,
    label: id === 'okta' ? 'Okta' : 'Auth0',
    issuer,
    clientId,
    clientSecret,
    scopes: oidcScopes,
    tokenAuthMethod,
    allowedConnections,
    maxAgeSeconds: sessionAbsoluteLifetimeSeconds(env),
  };
}

/**
 * Parses an optional token endpoint authentication method, applying the provider default when
 * unset. Returns null for unsupported values so a typo disables the provider instead of silently
 * changing how the secret is sent.
 */
function parseTokenAuthMethod(
  value: string | undefined,
  fallback: OidcTokenAuthMethod,
): OidcTokenAuthMethod | null {
  const trimmed = (value ?? '').trim();
  if (trimmed === '') {
    return fallback;
  }

  return trimmed === 'client_secret_basic' || trimmed === 'client_secret_post' ? trimmed : null;
}

/**
 * Parses the comma-separated Auth0 connection allowlist. An unset value allows every connection;
 * any malformed token returns null so a typo disables the provider instead of widening access.
 */
function parseAllowedConnections(value: string | undefined): ReadonlyArray<string> | null {
  const trimmed = (value ?? '').trim();
  if (trimmed === '') {
    return [];
  }

  const tokens = trimmed.split(',').map((token) => token.trim().toLowerCase());
  return tokens.every((token) => CONNECTION_NAME_PATTERN.test(token)) ? tokens : null;
}

/**
 * Parses an https URL, accepting a bare domain. Values with a query, a fragment, embedded
 * credentials or a port other than 443 are rejected: `IssuerHttp` only reaches issuers on the
 * default HTTPS port, so such an issuer leaves the provider unconfigured instead of failing every
 * sign-in.
 */
function parseHttpsUrl(value: string): URL | null {
  const trimmed = value.trim();
  if (trimmed === '') {
    return null;
  }

  try {
    const hasScheme = URL_SCHEME_PATTERN.test(trimmed);
    const url = new URL(hasScheme ? trimmed : `https://${trimmed}`);
    const isPlain =
      url.search === '' &&
      url.hash === '' &&
      url.username === '' &&
      url.password === '' &&
      url.port === '' &&
      !trimmed.includes('?') &&
      !trimmed.includes('#');
    return url.protocol === 'https:' && url.hostname !== '' && isPlain ? url : null;
  } catch {
    return null;
  }
}

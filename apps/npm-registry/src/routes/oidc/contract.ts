import { Schema } from 'effect';

import { DateTimeString } from '../../api/formats.ts';

/**
 * Path of the install (read) token exchange, which authenticates with the provider's OIDC token
 * instead of a registry token.
 */
export const OIDC_INSTALL_EXCHANGE_PATH = '/-/tarlane/v1/oidc/token/exchange/install';

/**
 * Successful npm-compatible OIDC token exchange response.
 */
export const OidcExchangeSuccess = Schema.Struct({
  /**
   * Token family returned by npm's OIDC publish token exchange endpoint.
   */
  token_type: Schema.Literal('oidc').annotate({
    description: "Token family returned by npm's OIDC exchange endpoint.",
  }),

  /**
   * Short-lived npm bearer token minted for publishing the target package.
   */
  token: Schema.String.annotate({
    description: 'Short-lived npm bearer token minted for the package.',
  }),

  /**
   * ISO timestamp for when the exchanged publish token was created.
   */
  created: DateTimeString.annotate({
    description: 'ISO timestamp for when the exchanged token was created.',
  }),

  /**
   * ISO timestamp for when the exchanged publish token expires.
   */
  expires: DateTimeString.annotate({
    description: 'ISO timestamp for when the exchanged token expires.',
  }),
}).annotate({ identifier: 'OidcExchangeSuccess' });

/**
 * Successful install (read) OIDC token exchange response.
 */
export const OidcInstallExchangeSuccess = Schema.Struct({
  /**
   * Token family identifying a short-lived read-only install session.
   */
  token_type: Schema.Literal('oidc_install').annotate({
    description: 'Token family: a read-only install session.',
  }),

  /**
   * Short-lived read-only npm bearer token for installing granted packages.
   */
  token: Schema.String.annotate({ description: 'Short-lived read-only npm bearer token.' }),

  /**
   * ISO timestamp for when the install token was created.
   */
  created: DateTimeString.annotate({
    description: 'ISO timestamp for when the token was created.',
  }),

  /**
   * ISO timestamp for when the install token expires.
   */
  expires: DateTimeString.annotate({ description: 'ISO timestamp for when the token expires.' }),

  /**
   * Registry base URL the install token is valid for, ending with a trailing slash.
   */
  registry: Schema.String.annotate({
    description: 'Registry URL the token is valid for, with a trailing slash.',
  }),
}).annotate({ identifier: 'OidcInstallExchangeSuccess' });

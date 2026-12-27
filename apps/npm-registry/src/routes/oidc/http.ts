import { HttpApiBuilder } from 'effect/http-api';

import { RegistryApi } from '../../api/api.ts';
import { respond } from '../../api/respond.ts';
import { handleOidcExchange, handleOidcInstallExchange } from './index.ts';

/**
 * Handlers for the OIDC exchange group. The edge does not require a registry token for these
 * routes; they verify the provider's OIDC token themselves.
 */
export const OidcHandlers = HttpApiBuilder.group(RegistryApi, 'oidc', (handlers) =>
  handlers
    .handle('exchangeOidcToken', ({ params }) => respond(handleOidcExchange(params.package_name)))
    .handle('exchangeOidcInstallToken', () => respond(handleOidcInstallExchange())),
);

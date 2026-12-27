import { HttpApiBuilder } from 'effect/http-api';

import { RegistryApi } from '../../api/api.ts';
import { respond } from '../../api/respond.ts';
import { dashboardOnly, handleCouchUser, handleGetProfile, handleListTokens } from './index.ts';

/**
 * Handlers for the accounts group. Creating, revoking and editing tokens and profiles happens in
 * the dashboard, so those routes answer 501.
 */
export const AccountsHandlers = HttpApiBuilder.group(RegistryApi, 'accounts', (handlers) =>
  handlers
    .handle('listTokens', () => respond(handleListTokens))
    .handle('createToken', () => respond(dashboardOnly('create tokens in the Tarlane dashboard')))
    .handle('deleteToken', () => respond(dashboardOnly('revoke tokens in the Tarlane dashboard')))
    .handle('getProfile', () => respond(handleGetProfile))
    .handle('getCouchUser', () => respond(handleCouchUser))
    .handle('updateProfile', () =>
      respond(dashboardOnly('edit your profile in the Tarlane dashboard')),
    ),
);

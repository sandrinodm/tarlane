import { HttpApiBuilder } from 'effect/http-api';

import { RegistryApi } from '../../api/api.ts';
import { respond } from '../../api/respond.ts';
import { handleConfigureTrust, handleListTrust, handleRevokeTrust } from './index.ts';

/**
 * Handlers for the trusted publisher group.
 */
export const TrustHandlers = HttpApiBuilder.group(RegistryApi, 'trust', (handlers) =>
  handlers
    .handle('getTrustedPublishers', ({ params }) =>
      respond(handleListTrust(params.escapedPackageName)),
    )
    .handleRaw('configureTrustedPublisher', ({ params }) =>
      respond(handleConfigureTrust(params.escapedPackageName)),
    )
    .handle('deleteTrustedPublisher', ({ params }) =>
      respond(handleRevokeTrust(params.escapedPackageName, params.configId)),
    ),
);

import { HttpApiBuilder } from 'effect/http-api';

import { RegistryApi } from '../../api/api.ts';
import { respond } from '../../api/respond.ts';
import { handleAttestations } from './index.ts';

/**
 * Handlers for the attestations group.
 */
export const AttestationsHandlers = HttpApiBuilder.group(RegistryApi, 'attestations', (handlers) =>
  handlers
    .handle('getPackageAttestations', ({ params }) => respond(handleAttestations(params.spec)))
    .handle('getScopedPackageAttestations', ({ params }) =>
      respond(handleAttestations(`${params.scope}/${params.spec}`)),
    ),
);

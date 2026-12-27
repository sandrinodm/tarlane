import { HttpApiBuilder } from 'effect/http-api';

import { RegistryApi } from '../../api/api.ts';
import { respond } from '../../api/respond.ts';
import { handleWhoami } from './index.ts';

/**
 * Handlers for the whoami group.
 */
export const WhoamiHandlers = HttpApiBuilder.group(RegistryApi, 'whoami', (handlers) =>
  handlers.handle('whoami', () => respond(handleWhoami)),
);

import { HttpApiBuilder } from 'effect/http-api';

import { RegistryApi } from '../../api/api.ts';
import { respond } from '../../api/respond.ts';
import { handleKeys } from './index.ts';

/**
 * Handlers for the registry keys group.
 */
export const KeysHandlers = HttpApiBuilder.group(RegistryApi, 'keys', (handlers) =>
  handlers.handle('getRegistryKeys', () => respond(handleKeys)),
);

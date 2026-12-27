import { Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';

import { RegistryApi } from '../../api/api.ts';
import { queryParam, respond } from '../../api/respond.ts';
import { handleAll, handleChanges } from './index.ts';

/**
 * Handlers for the change feed group.
 */
export const ChangesHandlers = HttpApiBuilder.group(RegistryApi, 'changes', (handlers) =>
  handlers
    .handle('listChanges', () =>
      respond(
        Effect.gen(function* () {
          return yield* handleChanges(yield* queryParam('since'), yield* queryParam('limit'));
        }),
      ),
    )
    .handle('listAllPackages', () => respond(handleAll(null)))
    .handle('listAllPackagesSince', () =>
      respond(
        Effect.gen(function* () {
          return yield* handleAll((yield* queryParam('startkey')) ?? '');
        }),
      ),
    ),
);

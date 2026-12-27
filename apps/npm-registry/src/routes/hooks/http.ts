import { Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';

import { RegistryApi } from '../../api/api.ts';
import { queryParam, respond } from '../../api/respond.ts';
import {
  handleCreateHook,
  handleDeleteHook,
  handleGetHook,
  handleListHooks,
  handleUpdateHook,
} from './index.ts';

/**
 * Handlers for the hooks group. The JSON bodies are read by the handlers (size limit and error
 * envelopes), so these are raw handlers.
 */
export const HooksHandlers = HttpApiBuilder.group(RegistryApi, 'hooks', (handlers) =>
  handlers
    .handleRaw('createHook', () => respond(handleCreateHook))
    .handle('listHooks', () =>
      respond(
        Effect.gen(function* () {
          return yield* handleListHooks(
            yield* queryParam('limit'),
            yield* queryParam('offset'),
            yield* queryParam('package'),
          );
        }),
      ),
    )
    .handle('getHook', ({ params }) => respond(handleGetHook(params.id)))
    .handleRaw('updateHook', ({ params }) => respond(handleUpdateHook(params.id)))
    .handle('deleteHook', ({ params }) => respond(handleDeleteHook(params.id))),
);

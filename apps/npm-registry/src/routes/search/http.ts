import { Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';

import { RegistryApi } from '../../api/api.ts';
import { queryParam, respond } from '../../api/respond.ts';
import { handleSearch } from './index.ts';

/**
 * Handlers for the search group.
 */
export const SearchHandlers = HttpApiBuilder.group(RegistryApi, 'search', (handlers) =>
  handlers.handle('getV1Search', () =>
    respond(
      Effect.gen(function* () {
        return yield* handleSearch(
          (yield* queryParam('text')) ?? '',
          yield* queryParam('size'),
          yield* queryParam('from'),
        );
      }),
    ),
  ),
);

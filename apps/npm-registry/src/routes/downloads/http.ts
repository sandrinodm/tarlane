import { Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';

import { RegistryApi } from '../../api/api.ts';
import { respond } from '../../api/respond.ts';
import { aggregateUnsupported, handleDownloads } from './index.ts';

/**
 * Handlers for the downloads group.
 */
export const DownloadsHandlers = HttpApiBuilder.group(RegistryApi, 'downloads', (handlers) =>
  handlers
    .handle('getAggregateDownloadsPoint', () => respond(Effect.sync(aggregateUnsupported)))
    .handle('getAggregateDownloadsRange', () => respond(Effect.sync(aggregateUnsupported)))
    .handle('getDownloadsPoint', ({ params }) =>
      respond(handleDownloads('point', params.period, params.packageName)),
    )
    .handle('getScopedDownloadsPoint', ({ params }) =>
      respond(handleDownloads('point', params.period, `${params.scope}/${params.packageName}`)),
    )
    .handle('getDownloadsRange', ({ params }) =>
      respond(handleDownloads('range', params.period, params.packageName)),
    )
    .handle('getScopedDownloadsRange', ({ params }) =>
      respond(handleDownloads('range', params.period, `${params.scope}/${params.packageName}`)),
    ),
);

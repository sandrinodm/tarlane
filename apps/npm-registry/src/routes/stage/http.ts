import { Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';

import { RegistryApi } from '../../api/api.ts';
import { queryParam, respond } from '../../api/respond.ts';
import {
  handleApprove,
  handleDeleteStaged,
  handleGetStaged,
  handleListStaged,
  handleStage,
  handleStagedTarball,
  handleVersionStatus,
} from './index.ts';

/**
 * Handlers for the staged publish group.
 */
export const StageHandlers = HttpApiBuilder.group(RegistryApi, 'stage', (handlers) =>
  handlers
    .handleRaw('stagePackageVersion', ({ params }) =>
      respond(handleStage(params.escapedPackageName)),
    )
    .handle('getStageItems', () =>
      respond(
        Effect.gen(function* () {
          return yield* handleListStaged(
            (yield* queryParam('package')) ?? null,
            (yield* queryParam('page')) ?? null,
            (yield* queryParam('perPage')) ?? null,
          );
        }),
      ),
    )
    .handle('getStagePackageVersion', ({ params }) => respond(handleGetStaged(params.stageId)))
    .handle('deleteStagePackageVersion', ({ params }) =>
      respond(handleDeleteStaged(params.stageId)),
    )
    .handle('approveStagePackageVersion', ({ params }) => respond(handleApprove(params.stageId)))
    .handle('getStagePackageTarball', ({ params }) => respond(handleStagedTarball(params.stageId)))
    .handle('getPackageVersionStatus', ({ params }) =>
      respond(handleVersionStatus(params.escapedPackageName, params.version)),
    ),
);

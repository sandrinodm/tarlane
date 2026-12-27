import { HttpApiBuilder } from 'effect/http-api';

import { RegistryApi } from '../../api/api.ts';
import { respond } from '../../api/respond.ts';
import {
  handleListDistTags,
  handlePackageMetadata,
  handlePackageTarball,
  handlePackageVersion,
  handlePackageVisibility,
  scopedTarballSegment,
} from './index.ts';
import {
  handleDeleteDistTag,
  handleDeleteTarball,
  handlePackageAccess,
  handlePackagePublish,
  handleSetDistTag,
  handleUnpublishPackage,
  handleUnpublishVersions,
} from './write.ts';

/**
 * Handlers for the packages group. Bodies (publish documents up to 150 MB, access and unpublish
 * documents) are read by the handlers with their own size limits and error envelopes, so those
 * endpoints use raw handlers.
 */
export const PackagesHandlers = HttpApiBuilder.group(RegistryApi, 'packages', (handlers) =>
  handlers
    .handle('getPackageMetadata', ({ params }) =>
      respond(handlePackageMetadata(params.escapedPackageName)),
    )
    .handleRaw('publish', ({ params }) => respond(handlePackagePublish(params.escapedPackageName)))
    .handle('getPackageVersion', ({ params }) =>
      respond(handlePackageVersion(params.escapedPackageName, params.versionOrTag)),
    )
    .handle('downloadPackageTarball', ({ params }) =>
      respond(handlePackageTarball(params.escapedPackageName, params.tarballName)),
    )
    .handle('downloadScopedPackageTarball', ({ params }) =>
      respond(
        handlePackageTarball(
          params.escapedPackageName,
          scopedTarballSegment(params.tarballScope, params.tarballName),
        ),
      ),
    )
    .handleRaw('unpublishVersions', ({ params }) =>
      respond(handleUnpublishVersions(params.escapedPackageName, params.rev)),
    )
    .handle('unpublishPackage', ({ params }) =>
      respond(handleUnpublishPackage(params.escapedPackageName, params.rev)),
    )
    .handle('deletePackageTarball', ({ params }) =>
      respond(handleDeleteTarball(params.escapedPackageName, params.tarballName, params.rev)),
    )
    .handle('deleteScopedPackageTarball', ({ params }) =>
      respond(
        handleDeleteTarball(
          params.escapedPackageName,
          scopedTarballSegment(params.tarballScope, params.tarballName),
          params.rev,
        ),
      ),
    )
    .handle('getPackageVisibility', ({ params }) =>
      respond(handlePackageVisibility(params.escapedPackageName)),
    )
    .handle('listDistTags', ({ params }) => respond(handleListDistTags(params.escapedPackageName)))
    .handleRaw('setDistTag', ({ params }) =>
      respond(handleSetDistTag(params.escapedPackageName, params.tag)),
    )
    .handle('deleteDistTag', ({ params }) =>
      respond(handleDeleteDistTag(params.escapedPackageName, params.tag)),
    )
    .handleRaw('setPackageAccess', ({ params }) =>
      respond(handlePackageAccess(params.escapedPackageName)),
    ),
);

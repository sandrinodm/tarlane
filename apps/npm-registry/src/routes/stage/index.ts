import { decodePackageSegment, parsePackageName } from '@tarlane/npm';
import { clientIpAddress, IncomingRequest, userAgent } from '@tarlane/workers';
import { Effect } from 'effect';

import {
  canPerformPackageAction,
  forbiddenPackageAction,
  requireFreshToken,
  requireToken,
} from '../../auth/tokens.ts';
import { PUBLISH_BODY_READ_TIMEOUT_MS, withBodyReadTimeout } from '../../http/body.ts';
import { jsonResponse, noStoreHeaders } from '../../http/responses.ts';
import { readPublishDocument } from '../../packages/publish/read-document.ts';
import {
  approveStagedVersion,
  deleteStagedVersion,
  getStagedTarball,
  getStagedVersion,
  getVersionStatus,
  listStagedVersions,
  stageVersion,
} from '../../packages/staging/index.ts';
import { RegistryError } from '../../runtime/errors.ts';
import { digitsInteger, queryInteger } from '../../runtime/query.ts';

/**
 * Default page size for `GET /-/stage`.
 */
const DEFAULT_STAGE_PAGE_SIZE = 20;

/**
 * Staged list page numbers: up to six digits.
 */
const STAGE_QUERY_INTEGER = digitsInteger(6);

/**
 * Handles `POST /-/stage/package/{package}`.
 */
const handleStage = Effect.fn('Stage.handleStage')(function* (escapedPackageName: string) {
  yield* authorizeStage(escapedPackageName);
  const document = yield* withBodyReadTimeout(readPublishDocument(), PUBLISH_BODY_READ_TIMEOUT_MS);
  // The caller may have lost access while the document was read.
  yield* requireFreshToken;
  const { packageName, token, actor } = yield* authorizeStage(escapedPackageName);
  const stageId = yield* stageVersion(packageName, document, token, actor);
  return jsonResponse(
    { message: 'Package version staged successfully.', stageId },
    { status: 201 },
  );
}, Effect.scoped);

/**
 * Requires a token that may stage versions of the package.
 */
const authorizeStage = Effect.fnUntraced(function* (escapedPackageName: string) {
  const { token, actor } = yield* requireActor;
  const packageName = parsePackageName(escapedPackageName);
  if (packageName === null) {
    return yield* RegistryError.notFound('package not found');
  }

  if (!(yield* canPerformPackageAction(token, packageName.name, packageName.scope, 'stage'))) {
    return yield* forbiddenPackageAction(
      token,
      packageName.name,
      packageName.scope,
      'token cannot stage package versions',
    );
  }

  return { packageName: packageName.name, token, actor };
});

/**
 * Handles `GET /-/stage`.
 */
const handleList = Effect.fn('Stage.handleList')(function* (
  packageFilter: string | null,
  page: string | null,
  perPage: string | null,
) {
  const token = yield* requireToken;
  const packageName = packageFilter === null ? null : parsePackageName(packageFilter);
  if (packageFilter !== null && packageName === null) {
    return yield* RegistryError.create(
      400,
      'invalid_request',
      'package filter is invalid',
      'E_INVALID_REQUEST',
    );
  }

  return jsonResponse(
    yield* listStagedVersions(token, {
      packageName: packageName?.normalizedName ?? null,
      page: integerQuery(page, 0),
      perPage: integerQuery(perPage, DEFAULT_STAGE_PAGE_SIZE),
    }),
  );
});

/**
 * Handles `GET /-/stage/{id}`.
 */
const handleGet = Effect.fn('Stage.handleGet')(function* (stageId: string) {
  const token = yield* requireToken;
  return jsonResponse(yield* getStagedVersion(token, stageId));
});

/**
 * Handles `DELETE /-/stage/{id}`.
 */
const handleDelete = Effect.fn('Stage.handleDelete')(function* (stageId: string) {
  const { token, actor } = yield* requireActor;
  yield* deleteStagedVersion(token, stageId, actor);
  return new Response(null, { status: 204 });
});

/**
 * Handles `POST /-/stage/{id}/approve`.
 */
const handleApprove = Effect.fn('Stage.handleApprove')(function* (stageId: string) {
  const { token, actor } = yield* requireActor;
  yield* approveStagedVersion(token, stageId, actor);
  return jsonResponse(
    { message: 'Package version approved and published successfully.' },
    { status: 201 },
  );
});

/**
 * Handles `GET /-/stage/{id}/tarball`.
 */
const handleTarball = Effect.fn('Stage.handleTarball')(function* (stageId: string) {
  const token = yield* requireToken;
  const { object } = yield* getStagedTarball(token, stageId);
  return new Response(object.body, {
    status: 200,
    headers: noStoreHeaders({
      'Content-Type': object.httpMetadata?.contentType ?? 'application/octet-stream',
      'Content-Length': String(object.size),
    }),
  });
});

/**
 * Handles `GET /-/package/{package}/version/{version}/status`.
 */
const handleVersionStatus = Effect.fn('handleVersionStatus')(function* (
  escapedPackageName: string,
  versionSegment: string,
) {
  const token = yield* requireToken;
  const packageName = parsePackageName(escapedPackageName);
  const version = decodePackageSegment(versionSegment);
  if (packageName === null || version === null) {
    return yield* RegistryError.notFound('version not found');
  }

  return jsonResponse(yield* getVersionStatus(token, packageName.name, version));
});

/**
 * Requires a token and builds its audit attribution.
 */
const requireActor = Effect.gen(function* () {
  const request = yield* IncomingRequest;
  const token = yield* requireToken;
  return {
    token,
    actor: {
      tokenId: token.id,
      label: token.name,
      ipAddress: clientIpAddress(request),
      userAgent: userAgent(request),
    },
  };
});

/**
 * Parses a non-negative integer query parameter.
 */
function integerQuery(value: string | null, fallback: number): number {
  return queryInteger(value, fallback, STAGE_QUERY_INTEGER);
}

export {
  handleApprove,
  handleDelete as handleDeleteStaged,
  handleGet as handleGetStaged,
  handleList as handleListStaged,
  handleStage,
  handleTarball as handleStagedTarball,
  handleVersionStatus,
};

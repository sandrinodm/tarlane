import type { PackageName } from '@tarlane/npm';

import { decodePackageSegment, parsePackageName } from '@tarlane/npm';
import { clientIpAddress, IncomingRequest, userAgent } from '@tarlane/workers';
import { Effect, Schema } from 'effect';

import type { AuthToken } from '../../auth/tokens.ts';

import {
  canOwnPackage,
  canPerformPackageAction,
  forbiddenPackageAction,
  isAdminToken,
  requireFreshToken,
  requireToken,
} from '../../auth/tokens.ts';
import {
  JSON_BODY_READ_TIMEOUT_MS,
  PUBLISH_BODY_READ_TIMEOUT_MS,
  withBodyReadTimeout,
} from '../../http/body.ts';
import { jsonResponse } from '../../http/responses.ts';
import {
  applyDeprecations,
  confirmTarballRemoval,
  isMetadataUpdateDocument,
  removeDistTag,
  setDistTag,
  setPublishPolicy,
  unpublishPackage,
  unpublishVersions,
} from '../../packages/management/index.ts';
import { activatePublish, validatePublishDocument } from '../../packages/publish/index.ts';
import { readMetadataDocument, readPublishDocument } from '../../packages/publish/read-document.ts';
import { setPackageVisibility } from '../../packages/visibility.ts';
import { RegistryConfig } from '../../runtime/config.ts';
import { RegistryError } from '../../runtime/errors.ts';
import { PACKAGE_NOT_FOUND, unscopedTarballName } from './index.ts';
import { PackageAccessRequest } from './requests.ts';
import {
  authorizeFreshPackageWrite,
  authorizePackageWrite,
  denyPackageWrite,
  managementActor,
  readPublishJsonBody,
} from './write-auth.ts';

/**
 * Maximum decoded JSON body size for package access and MFA policy mutations (16 KiB).
 */
const MAX_ACCESS_BODY_BYTES = 16 * 1024;

/**
 * Maximum decoded JSON body size for dist-tag version assignments (4 KiB).
 */
const MAX_DIST_TAG_BODY_BYTES = 4 * 1024;

/**
 * Handles Package Access for npm package route handlers. It translates request state into domain
 * calls and npm-compatible responses.
 */
const handlePackageAccess = Effect.fn('handlePackageAccess')(function* (
  escapedPackageName: string,
) {
  const request = yield* IncomingRequest;
  const token = yield* requireToken;
  const packageName = parsePackageName(escapedPackageName);
  if (packageName === null) {
    return yield* RegistryError.notFound(PACKAGE_NOT_FOUND);
  }

  if (!(yield* canPerformPackageAction(token, packageName.name, packageName.scope, 'manage'))) {
    return yield* forbiddenPackageAction(
      token,
      packageName.name,
      packageName.scope,
      'token cannot update package access',
    );
  }

  const body = yield* withBodyReadTimeout(
    readPublishJsonBody(MAX_ACCESS_BODY_BYTES),
    JSON_BODY_READ_TIMEOUT_MS,
  );
  const parsed = yield* decodeAccessRequest(body);
  const freshToken = yield* requireFreshToken;
  const changesPolicy =
    parsed.publish_requires_tfa !== undefined ||
    parsed.automation_token_overrides_tfa !== undefined;
  // npm's older `restricted` spelling means `private`.
  const visibility = parsed.access === 'restricted' ? 'private' : parsed.access;
  // Every requested change is authorized before any is applied, so a denied
  // request never leaves the package partly updated.
  if (changesPolicy && !(yield* canOwnPackage(freshToken, packageName.name, packageName.scope))) {
    return yield* forbiddenPackageAction(
      freshToken,
      packageName.name,
      packageName.scope,
      'only package owners or administrators can change the publish policy',
    );
  }

  if (visibility !== undefined) {
    yield* authorizeVisibilityChange(freshToken, packageName, visibility);
  }

  if (changesPolicy) {
    yield* setPublishPolicy(
      packageName.name,
      {
        publishRequiresTfa: parsed.publish_requires_tfa,
        automationTokenOverridesTfa: parsed.automation_token_overrides_tfa,
      },
      managementActor(freshToken, request),
    );
  }

  if (visibility === undefined) {
    return new Response(null, { status: 200 });
  }

  yield* setPackageVisibility({
    packageName: packageName.normalizedName,
    visibility,
    tokenId: freshToken.id,
    actor: freshToken.name,
    ipAddress: clientIpAddress(request),
    userAgent: userAgent(request),
  });
  return new Response(null, { status: 200 });
});

/**
 * Decodes the access or policy document. Any other shape is a publish_invalid error, which tells
 * the client which settings the route accepts.
 */
const decodeAccessRequest = Effect.fnUntraced(function* (body: unknown) {
  return yield* Schema.decodeUnknownEffect(PackageAccessRequest)(body).pipe(
    Effect.mapError(() =>
      RegistryError.create(
        400,
        'publish_invalid',
        'package access must set access to public, private, or restricted, or set the mfa policy',
        'E_PUBLISH_INVALID',
      ),
    ),
  );
});

/**
 * Checks that the token may change a package's visibility. Making a package public also requires an
 * administrator token.
 */
const authorizeVisibilityChange = Effect.fnUntraced(function* (
  token: AuthToken,
  packageName: PackageName,
  visibility: 'public' | 'private',
) {
  const allowed =
    visibility === 'public'
      ? isAdminToken(token) &&
        (yield* canPerformPackageAction(token, packageName.name, packageName.scope, 'manage'))
      : yield* canPerformPackageAction(token, packageName.name, packageName.scope, 'manage');
  if (!allowed) {
    return yield* forbiddenPackageAction(
      token,
      packageName.name,
      packageName.scope,
      'token cannot update package access',
    );
  }

  return undefined;
});

/**
 * Handles Package Publish for npm package route handlers. It translates request state into domain
 * calls and npm-compatible responses.
 */
const handlePackagePublish = Effect.fn('handlePackagePublish')(function* (
  escapedPackageName: string,
) {
  const request = yield* IncomingRequest;
  const token = yield* requireToken;
  const packageName = parsePackageName(escapedPackageName);
  if (packageName === null) {
    return yield* RegistryError.notFound(PACKAGE_NOT_FOUND);
  }

  const [mayUpload, mayManage] = yield* Effect.all(
    [
      canPerformPackageAction(token, packageName.name, packageName.scope, 'publish'),
      canPerformPackageAction(token, packageName.name, packageName.scope, 'manage'),
    ],
    { concurrency: 1 },
  );
  if (!mayUpload && !mayManage) {
    return yield* denyPackageWrite(token, packageName, 'publish');
  }

  const document = yield* mayUpload
    ? withBodyReadTimeout(readPublishDocument(), PUBLISH_BODY_READ_TIMEOUT_MS)
    : withBodyReadTimeout(readMetadataDocument(), PUBLISH_BODY_READ_TIMEOUT_MS).pipe(
        Effect.catchTag('PublishAttachmentRefused', () => refuseUpload(escapedPackageName)),
      );
  const auth = yield* authorizeFreshPackageWrite(
    escapedPackageName,
    isMetadataUpdateDocument(document) ? 'manage' : 'publish',
  );
  if (isMetadataUpdateDocument(document)) {
    yield* applyDeprecations(auth.packageName.name, document, managementActor(auth.token, request));
    return jsonResponse({ success: true });
  }

  const config = yield* RegistryConfig;
  const publish = yield* validatePublishDocument({
    routePackageName: auth.packageName.name,
    document,
    maxPublishBytes: config.maxPublishBytes,
    maxReadmeBytes: config.maxReadmeBytes,
  });
  yield* activatePublish({
    publish,
    tokenId: auth.token.id,
    requestedBy: auth.token,
    actor: auth.token.name,
    ipAddress: clientIpAddress(request),
    userAgent: userAgent(request),
  }).pipe(
    Effect.catchTag('PublishActivationError', (error) => Effect.fail(error.toRegistryError())),
  );

  return jsonResponse({ success: true });
}, Effect.scoped);

/**
 * Denies the publish of a caller who may only manage the package, with the usual reason and audit
 * event. The tarball was not read, so a caller allowed to publish since then has to send it again.
 */
const refuseUpload = Effect.fnUntraced(function* (escapedPackageName: string) {
  yield* authorizeFreshPackageWrite(escapedPackageName, 'publish');
  return yield* RegistryError.create(
    409,
    'conflict',
    'publish permission changed during the request; try again',
    'E_REVISION_CONFLICT',
  );
});

/**
 * Handles the packument PUT from `npm unpublish pkg@version`.
 */
const handleUnpublishVersions = Effect.fn('handleUnpublishVersions')(function* (
  escapedPackageName: string,
  revSegment: string,
) {
  const request = yield* IncomingRequest;
  yield* authorizePackageWrite(escapedPackageName, 'manage');
  const document = yield* withBodyReadTimeout(
    readMetadataDocument(),
    PUBLISH_BODY_READ_TIMEOUT_MS,
  ).pipe(
    Effect.catchTag('PublishAttachmentRefused', () =>
      Effect.fail(
        RegistryError.create(
          400,
          'publish_invalid',
          'unpublish documents cannot carry attachments',
          'E_PUBLISH_INVALID',
        ),
      ),
    ),
  );
  const auth = yield* authorizeFreshPackageWrite(escapedPackageName, 'manage');
  yield* unpublishVersions(
    auth.packageName.name,
    decodePackageSegment(revSegment) ?? '',
    document,
    managementActor(auth.token, request),
  );
  return jsonResponse({ ok: true });
});

/**
 * Handles `npm unpublish pkg --force`.
 */
const handleUnpublishPackage = Effect.fn('handleUnpublishPackage')(function* (
  escapedPackageName: string,
  revSegment: string,
) {
  const request = yield* IncomingRequest;
  const auth = yield* authorizePackageWrite(escapedPackageName, 'manage');
  yield* unpublishPackage(
    auth.packageName.name,
    decodePackageSegment(revSegment) ?? '',
    managementActor(auth.token, request),
  );
  return jsonResponse({ ok: true });
});

/**
 * Handles the tarball DELETE that ends `npm unpublish pkg@version`.
 */
const handleDeleteTarball = Effect.fn('handleDeleteTarball')(function* (
  escapedPackageName: string,
  tarballNameSegment: string,
  revSegment: string,
) {
  const auth = yield* authorizePackageWrite(escapedPackageName, 'manage');
  yield* confirmTarballRemoval(
    auth.packageName.name,
    unscopedTarballName(decodePackageSegment(tarballNameSegment) ?? '', auth.packageName.scope),
    decodePackageSegment(revSegment) ?? '',
  );
  return jsonResponse({ ok: true });
});

/**
 * Handles `npm dist-tag add`, whose body is the target version as JSON.
 */
const handleSetDistTag = Effect.fn('handleSetDistTag')(function* (
  escapedPackageName: string,
  tagSegment: string,
) {
  const request = yield* IncomingRequest;
  yield* authorizePackageWrite(escapedPackageName, 'dist_tag');
  const tag = decodePackageSegment(tagSegment) ?? '';
  const version = yield* withBodyReadTimeout(
    readPublishJsonBody(MAX_DIST_TAG_BODY_BYTES),
    JSON_BODY_READ_TIMEOUT_MS,
  );
  const auth = yield* authorizeFreshPackageWrite(escapedPackageName, 'dist_tag');
  yield* setDistTag(auth.packageName.name, tag, version, managementActor(auth.token, request));
  return jsonResponse({ ok: true });
});

/**
 * Handles `npm dist-tag rm`.
 */
const handleDeleteDistTag = Effect.fn('handleDeleteDistTag')(function* (
  escapedPackageName: string,
  tagSegment: string,
) {
  const request = yield* IncomingRequest;
  const auth = yield* authorizePackageWrite(escapedPackageName, 'dist_tag');
  const tag = decodePackageSegment(tagSegment) ?? '';
  yield* removeDistTag(auth.packageName.name, tag, managementActor(auth.token, request));
  return jsonResponse({ ok: true });
});

export {
  handleDeleteDistTag,
  handleDeleteTarball,
  handlePackageAccess,
  handlePackagePublish,
  handleSetDistTag,
  handleUnpublishPackage,
  handleUnpublishVersions,
};

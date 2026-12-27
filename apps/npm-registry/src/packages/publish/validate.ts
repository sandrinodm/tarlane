import { buildAbbreviatedManifest, isPublishedAs, isValidSemverVersion } from '@tarlane/npm';
import { inspectTarball } from '@tarlane/npm/effect';
import { StorageError } from '@tarlane/storage';
import { Effect } from 'effect';

import type { StoredPublishTarball } from './tarball-storage.ts';
import type { PublishValidationInput, ValidatedPublish } from './types.ts';

import { RegistryError } from '../../runtime/errors.ts';
import { isJsonRecord, parseJsonRecord } from '../../runtime/json.ts';
import { checkProvenanceBundle } from '../provenance.ts';
import { MAX_UNPACKED_TARBALL_BYTES } from '../tarball.ts';
import { resolvePublishVisibility } from '../visibility.ts';
import { validateTarballAttachment } from './attachments.ts';
import { failure, invalid } from './failures.ts';
import { recordField, stringField, unscopedAttachmentName } from './fields.ts';
import { buildPackageMetadata, sanitizeManifest, validateDistTags } from './manifest.ts';
import { asByteStream, isStoredPublishTarball, openPublishTarball } from './tarball-storage.ts';

/**
 * README text kept when the publish sets no limit of its own. Oversized READMEs are truncated to
 * this many UTF-8 bytes.
 */
const DEFAULT_README_BYTE_LIMIT = 256 * 1024;

/**
 * Stream wrapper returned by {@link monitorArchiveReads} so archive corruption can be distinguished
 * from underlying R2 read errors.
 */
type MonitoredArchiveReads = {
  /**
   * Byte stream forwarded to the tarball inspector.
   */
  stream: ReadableStream<Uint8Array>;

  /**
   * Returns the captured stream read failure when the R2 reader rejected before EOF.
   */
  failure: () => { cause: unknown } | undefined;
};

/**
 * Validates an npm CouchDB-style publish document.
 *
 * The validator produces a normalized package publish model that downstream storage code can
 * persist without re-reading untrusted JSON fields.
 */
export const validatePublishDocument = Effect.fn('validatePublishDocument')(function* (
  input: PublishValidationInput,
) {
  const { document, version, rawManifest, attachments } = yield* validatePublishEnvelope(input);
  const attachmentResult = yield* validateTarballAttachment(
    rawManifest,
    attachments,
    input.routePackageName,
    version,
  );
  if (attachmentResult.tarball.length > input.maxPublishBytes) {
    return yield* failure(
      413,
      'payload_too_large',
      'tarball exceeds maximum publish size',
      'E_PAYLOAD_TOO_LARGE',
    );
  }

  const maxReadmeBytes =
    input.maxReadmeBytes ?? input.maxReadmeBytesInD1 ?? DEFAULT_README_BYTE_LIMIT;
  const archive = yield* validateArchive(
    attachmentResult.tarball.content,
    Math.min(input.maxPublishBytes, MAX_UNPACKED_TARBALL_BYTES),
    maxReadmeBytes,
  );
  const packageJson = yield* validatePackageJson(
    archive.packageJson,
    input.routePackageName,
    version,
  );
  yield* verifyProvenanceBundles(
    attachmentResult.provenanceAttachments,
    input.routePackageName,
    version,
    attachmentResult.sha512Hex,
  );

  const distTags = yield* validateDistTags(document, version);
  const packageName = input.routePackageName.toLowerCase();
  const { explicitPublishAccess, visibility } = yield* resolveAccessAndVisibility(
    packageName,
    document.access,
  );

  const scope = packageName.startsWith('@') ? (packageName.split('/')[0] ?? null) : null;
  const abbreviatedManifest = buildAbbreviatedManifest(
    sanitizeManifest(rawManifest, packageName, version, false),
    { hasBindingGyp: archive.hasBindingGyp, packageJson },
  );
  const manifest = sanitizeManifest(
    rawManifest,
    packageName,
    version,
    abbreviatedManifest.hasInstallScript === true,
  );
  const packageMetadata = yield* buildPackageMetadata(
    document,
    manifest,
    archive.readme,
    maxReadmeBytes,
  );
  return {
    packageName,
    normalizedName: packageName,
    scope,
    visibility,
    publishAccess: explicitPublishAccess,
    version,
    manifest,
    abbreviatedManifest,
    packageMetadata,
    distTags,
    // npm names scoped attachments `@scope/pkg-1.0.0.tgz`; npmjs serves them
    // as `pkg-1.0.0.tgz`, so the unscoped filename is what gets stored.
    tarball: {
      attachmentName: unscopedAttachmentName(attachmentResult.tarball.attachmentName, scope),
      contentType: attachmentResult.tarball.contentType,
      content: attachmentResult.tarball.content,
      length: attachmentResult.tarball.length,
      sha1: attachmentResult.tarball.sha1,
      sha512Integrity: attachmentResult.tarball.sha512Integrity,
    },
    provenanceAttachments: attachmentResult.provenanceAttachments.map((attachment) => ({
      attachmentName: unscopedAttachmentName(attachment.attachmentName, scope),
      contentType: attachment.contentType,
      bytes: attachment.bytes,
      length: attachment.length,
    })),
  } satisfies ValidatedPublish;
});

/**
 * Checks top-level publish document structure, single semver version, matching names, and
 * `_attachments` presence.
 */
const validatePublishEnvelope = Effect.fnUntraced(function* (input: PublishValidationInput) {
  if (!isJsonRecord(input.document)) {
    return yield* invalid('publish document must be a JSON object');
  }

  const document = input.document;
  if (
    stringField(document, 'name') !== input.routePackageName ||
    stringField(document, '_id') !== input.routePackageName
  ) {
    return yield* failure(
      400,
      'publish_invalid',
      'package name does not match route',
      'E_PACKAGE_NAME_MISMATCH',
    );
  }

  const versions = recordField(document, 'versions');
  const versionEntries = versions === null ? [] : Object.entries(versions);
  const firstVersion = versionEntries[0];
  if (versionEntries.length !== 1 || firstVersion === undefined) {
    return yield* invalid('publish document must contain exactly one version');
  }

  const [version, rawManifest] = firstVersion;
  if (!isValidSemverVersion(version)) {
    return yield* failure(
      400,
      'publish_invalid',
      'version must be valid semver',
      'E_VERSION_INVALID',
    );
  }

  if (!isJsonRecord(rawManifest)) {
    return yield* invalid('version manifest must be a JSON object');
  }

  if (
    stringField(rawManifest, 'name') !== input.routePackageName ||
    stringField(rawManifest, 'version') !== version
  ) {
    return yield* failure(
      400,
      'publish_invalid',
      'manifest package name or version does not match',
      'E_PACKAGE_NAME_MISMATCH',
    );
  }

  const attachments = recordField(document, '_attachments');
  if (attachments === null) {
    return yield* failure(
      400,
      'publish_invalid',
      'tarball attachment is required',
      'E_ATTACHMENT_MISSING',
    );
  }

  return { document, version, rawManifest, attachments };
});

/**
 * Rejects corrupt or oversized archives before reserving a package version.
 */
const validateArchive = Effect.fnUntraced(function* (
  content: Uint8Array | StoredPublishTarball,
  maxBytes: number,
  maxReadmeBytes: number,
) {
  return yield* inspectPublishTarball(content, maxBytes, maxReadmeBytes).pipe(
    Effect.catchTags({
      TarballTooLarge: (error) =>
        failure(413, 'payload_too_large', error.message, 'E_PAYLOAD_TOO_LARGE'),
      TarballTooManyEntries: (error) =>
        failure(400, 'publish_invalid', error.message, 'E_ATTACHMENT_INVALID'),
      TarballCorrupt: () =>
        failure(
          400,
          'publish_invalid',
          'invalid or incomplete package tarball',
          'E_ATTACHMENT_INVALID',
        ),
    }),
  );
});

/**
 * Requires the package.json inside the tarball to name the package and version being published.
 * Clients install what that file says, so a different one would be hidden from the registry.
 */
const validatePackageJson = Effect.fnUntraced(function* (
  text: string | null,
  packageName: string,
  version: string,
) {
  const packageJson = parseJsonRecord(text);
  if (packageJson === null) {
    return yield* failure(
      400,
      'publish_invalid',
      'tarball must have a package.json with a JSON object of at most 1 MiB',
      'E_ATTACHMENT_INVALID',
    );
  }

  const name = stringField(packageJson, 'name');
  const declaredVersion = stringField(packageJson, 'version');
  if (
    name?.trim() !== packageName ||
    declaredVersion === null ||
    !isPublishedAs(declaredVersion, version)
  ) {
    return yield* failure(
      400,
      'publish_invalid',
      'package.json in the tarball has a different package name or version',
      'E_PACKAGE_NAME_MISMATCH',
    );
  }

  return packageJson;
});

/**
 * Checks each attached Sigstore provenance bundle against the published package identity and
 * tarball SHA-512 digest.
 */
const verifyProvenanceBundles = Effect.fnUntraced(function* (
  provenanceAttachments: ValidatedPublish['provenanceAttachments'],
  name: string,
  version: string,
  sha512Hex: string,
) {
  for (const provenance of provenanceAttachments) {
    const check = checkProvenanceBundle(provenance.bytes, { name, version, sha512Hex });
    if (!check.ok) {
      return yield* failure(400, 'publish_invalid', check.reason, 'E_ATTACHMENT_INVALID');
    }
  }

  return undefined;
});

/**
 * Validates the optional `access` field and resolves initial package visibility.
 */
const resolveAccessAndVisibility = Effect.fnUntraced(function* (
  packageName: string,
  publishAccess: unknown,
) {
  const accessIsAbsent = publishAccess === undefined || publishAccess === null;
  if (!accessIsAbsent && publishAccess !== 'public' && publishAccess !== 'restricted') {
    return yield* failure(
      400,
      'publish_invalid',
      'package access must be public or restricted',
      'E_PUBLISH_INVALID',
    );
  }

  const explicitPublishAccess: 'public' | 'restricted' | null = accessIsAbsent
    ? null
    : publishAccess;
  const visibility = yield* resolvePublishVisibility(packageName, publishAccess).pipe(
    Effect.mapError((error) =>
      RegistryError.create(error.status, error.error, error.reason, 'E_PUBLISH_INVALID'),
    ),
  );
  return { explicitPublishAccess, visibility };
});

/**
 * Inspects published archives while keeping the materialized fixture path available.
 */
const inspectPublishTarball = Effect.fnUntraced(function* (
  content: Uint8Array | StoredPublishTarball,
  maxBytes: number,
  maxReadmeBytes: number,
) {
  if (isStoredPublishTarball(content)) {
    const body = yield* openPublishTarball(content.key);
    const source = monitorArchiveReads(asByteStream(body));
    return yield* inspectTarball(source.stream, { maxBytes, maxReadmeBytes, strict: true }).pipe(
      Effect.catchTag('TarballCorrupt', (error) => {
        const failed = source.failure();
        return Effect.fail(
          failed === undefined
            ? error
            : new StorageError({
                operation: 'inspectPublishTarball',
                key: content.key,
                cause: failed.cause,
              }),
        );
      }),
    );
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(content);
      controller.close();
    },
  });
  return yield* inspectTarball(stream, { maxBytes, maxReadmeBytes, strict: true });
});

/**
 * Preserves R2 read errors when the gzip decoder reports both source and format failures as a
 * corrupt archive.
 */
function monitorArchiveReads(body: ReadableStream<Uint8Array>): MonitoredArchiveReads {
  const reader = body.getReader();
  let failed: { cause: unknown } | undefined;
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      try {
        const chunk = await reader.read();
        if (closed) {
          return;
        }

        if (chunk.done) {
          closed = true;
          reader.releaseLock();
          controller.close();
        } else {
          controller.enqueue(chunk.value);
        }
      } catch (cause) {
        if (!closed) {
          failed = { cause };
          closed = true;
          reader.releaseLock();
          controller.error(cause);
        }
      }
    },
    cancel: async (reason) => {
      if (!closed) {
        closed = true;
        await reader.cancel(reason).catch(() => undefined);
        reader.releaseLock();
      }
    },
  });
  return { stream, failure: () => failed };
}

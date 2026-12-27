import { Hashing, toHex } from '@tarlane/crypto';
import { Effect } from 'effect';

import type { RegistryError } from '../../runtime/errors.ts';
import type { JsonRecord } from '../../runtime/json.ts';
import type { PublishErrorCode, ValidatedPublish } from './types.ts';

import { isJsonRecord, parseJsonRecord } from '../../runtime/json.ts';
import { failure } from './failures.ts';
import { optionalStringField, unscopedAttachmentName } from './fields.ts';
import { isStoredPublishTarball } from './tarball-storage.ts';

/**
 * Maximum Sigstore provenance bundles accepted in a single publish request.
 */
const MAX_PROVENANCE_ATTACHMENTS = 8;

/**
 * Supported HTTP content types for npm tarball attachments.
 */
const ALLOWED_TARBALL_CONTENT_TYPES = new Set([
  'application/octet-stream',
  'application/gzip',
  'application/x-gzip',
]);

/**
 * Validates Tarball Attachment for npm publish activation. Validation fails closed before package
 * metadata, R2 objects, or token grants are persisted.
 */
export const validateTarballAttachment = Effect.fnUntraced(function* (
  manifest: JsonRecord,
  attachments: JsonRecord,
  packageName: string,
  version: string,
) {
  const { attachmentName, rawAttachment, provenanceEntries } = yield* partitionAttachmentEntries(
    attachments,
    packageName,
    version,
  );
  const { contentType, content, length } = yield* parseTarballPayload(rawAttachment);
  const digests = isStoredPublishTarball(content) ? content : yield* digestTarballBytes(content);
  yield* verifyManifestDist(manifest, attachmentName, digests);

  const provenanceAttachments: ValidatedPublish['provenanceAttachments'] = [];
  for (const [provenanceName, rawProvenance] of provenanceEntries) {
    provenanceAttachments.push(yield* validateProvenanceAttachment(provenanceName, rawProvenance));
  }

  return {
    tarball: {
      attachmentName,
      contentType,
      content,
      length,
      sha1: digests.sha1,
      sha512Integrity: digests.sha512Integrity,
    },
    provenanceAttachments,
    sha512Hex: digests.sha512Hex,
  };
});

/**
 * Splits `_attachments` into the single expected tarball entry and any Sigstore bundles.
 */
const partitionAttachmentEntries = Effect.fnUntraced(function* (
  attachments: JsonRecord,
  packageName: string,
  version: string,
) {
  const attachmentEntries = Object.entries(attachments);
  const tarballEntries = attachmentEntries.filter(([name]) => name.endsWith('.tgz'));
  const provenanceEntries = attachmentEntries.filter(([name]) => name.endsWith('.sigstore'));

  if (attachmentEntries.some(([name]) => !name.endsWith('.tgz') && !name.endsWith('.sigstore'))) {
    return yield* attachmentFailure(
      'only tarball and sigstore attachments are supported',
      'E_UNSUPPORTED_ATTACHMENT',
    );
  }

  const firstTarball = tarballEntries[0];
  if (tarballEntries.length !== 1 || firstTarball === undefined) {
    return yield* attachmentFailure(
      'exactly one tarball attachment is required',
      'E_ATTACHMENT_MISSING',
    );
  }

  const [attachmentName, rawAttachment] = firstTarball;
  // The tarball URL is derived from the attachment name, so it must name this
  // exact package version; otherwise a publish could shadow another version's
  // tarball lookup.
  const unscopedPackageName = packageName.startsWith('@')
    ? packageName.slice(packageName.indexOf('/') + 1)
    : packageName;
  if (
    attachmentName !== `${packageName}-${version}.tgz` &&
    attachmentName !== `${unscopedPackageName}-${version}.tgz`
  ) {
    return yield* attachmentFailure(
      `tarball attachment must be named ${unscopedPackageName}-${version}.tgz`,
      'E_ATTACHMENT_INVALID',
    );
  }

  if (!isJsonRecord(rawAttachment)) {
    return yield* attachmentFailure('tarball attachment must be an object', 'E_ATTACHMENT_INVALID');
  }

  if (provenanceEntries.length > MAX_PROVENANCE_ATTACHMENTS) {
    return yield* attachmentFailure(
      `at most ${MAX_PROVENANCE_ATTACHMENTS} sigstore attachments are supported`,
      'E_ATTACHMENT_INVALID',
    );
  }

  const normalizedScope = packageName.startsWith('@')
    ? packageName.slice(0, packageName.indexOf('/')).toLowerCase()
    : null;
  const seenProvenanceNames = new Set<string>();
  for (const [provenanceName] of provenanceEntries) {
    const unscoped = unscopedAttachmentName(provenanceName, normalizedScope);
    if (seenProvenanceNames.has(unscoped)) {
      return yield* attachmentFailure('duplicate sigstore attachment name', 'E_ATTACHMENT_INVALID');
    }

    seenProvenanceNames.add(unscoped);
  }

  return { attachmentName, rawAttachment, provenanceEntries };
});

/**
 * Validates the tarball attachment content type, decoded bytes, and declared length.
 */
const parseTarballPayload = Effect.fnUntraced(function* (rawAttachment: JsonRecord) {
  const contentType =
    optionalStringField(rawAttachment, 'content_type') ?? 'application/octet-stream';
  if (!ALLOWED_TARBALL_CONTENT_TYPES.has(contentType)) {
    return yield* attachmentFailure(
      'tarball content type is not supported',
      'E_ATTACHMENT_INVALID',
    );
  }

  const content = yield* readTarballContent(rawAttachment.data);
  const length = isStoredPublishTarball(content) ? content.length : content.byteLength;
  const expectedLength = typeof rawAttachment.length === 'number' ? rawAttachment.length : null;
  if (expectedLength !== null && expectedLength !== length) {
    return yield* attachmentFailure(
      'tarball attachment length does not match decoded bytes',
      'E_ATTACHMENT_INVALID',
    );
  }

  return { contentType, content, length };
});

/**
 * Verifies any client-declared `dist` tarball URL and digests against the uploaded attachment.
 */
const verifyManifestDist = Effect.fnUntraced(function* (
  manifest: JsonRecord,
  attachmentName: string,
  digests: { sha1: string; sha512Integrity: string },
) {
  const dist = isJsonRecord(manifest.dist) ? manifest.dist : {};
  const distTarball = optionalStringField(dist, 'tarball');
  if (distTarball !== null && !distTarball.endsWith(`/${attachmentName}`)) {
    return yield* attachmentFailure(
      'manifest tarball filename does not match attachment',
      'E_ATTACHMENT_MISSING',
    );
  }

  const distShasum = optionalStringField(dist, 'shasum');
  if (distShasum !== null && distShasum !== digests.sha1) {
    return yield* attachmentFailure(
      'tarball shasum does not match attachment bytes',
      'E_DIGEST_MISMATCH',
    );
  }

  const distIntegrity = optionalStringField(dist, 'integrity');
  if (distIntegrity !== null && distIntegrity !== digests.sha512Integrity) {
    return yield* attachmentFailure(
      'tarball integrity does not match attachment bytes',
      'E_DIGEST_MISMATCH',
    );
  }

  return undefined;
});

/**
 * Decoded Sigstore bundle payload along with whether the client supplied raw JSON text.
 */
type DecodedSigstoreBytes = {
  /**
   * True when the attachment `data` field contained JSON text instead of base64.
   */
  isJsonText: boolean;

  /**
   * Decoded bundle bytes, or null when base64 decoding failed.
   */
  bytes: Uint8Array | null;
};

/**
 * Decodes a Sigstore attachment body sent either as raw JSON text or base64.
 */
function decodeSigstoreBytes(data: string): DecodedSigstoreBytes {
  // libnpmpublish, pnpm, and Yarn send the bundle as raw JSON text. Base64 is
  // kept as a fallback for previously staged documents and custom tooling.
  const isJsonText = data.trimStart().startsWith('{');
  const bytes = isJsonText ? new TextEncoder().encode(data) : decodeBase64(data);
  return { isJsonText, bytes };
}

/**
 * Validates Provenance Attachment for npm publish activation. Validation fails closed before
 * package metadata, R2 objects, or token grants are persisted.
 */
function validateProvenanceAttachment(
  attachmentName: string,
  rawAttachment: unknown,
): Effect.Effect<ValidatedPublish['provenanceAttachments'][number], RegistryError> {
  if (!isJsonRecord(rawAttachment)) {
    return Effect.fail(
      attachmentFailure('sigstore attachment must be an object', 'E_ATTACHMENT_INVALID'),
    );
  }

  const contentType = optionalStringField(rawAttachment, 'content_type');
  if (contentType === null || !isSigstoreBundleContentType(contentType)) {
    return Effect.fail(
      attachmentFailure(
        'sigstore attachment content type is not supported',
        'E_ATTACHMENT_INVALID',
      ),
    );
  }

  const data = optionalStringField(rawAttachment, 'data');
  if (data === null) {
    return Effect.fail(
      attachmentFailure('sigstore attachment data is required', 'E_ATTACHMENT_INVALID'),
    );
  }

  const { isJsonText, bytes } = decodeSigstoreBytes(data);
  if (bytes === null || bytes.byteLength === 0) {
    return Effect.fail(
      attachmentFailure('sigstore attachment data is invalid', 'E_ATTACHMENT_INVALID'),
    );
  }

  return verifyProvenanceBundleMetadata({
    attachmentName,
    contentType,
    rawAttachment,
    bytes,
    jsonTextLength: isJsonText ? data.length : null,
  });
}

/**
 * Checks parsed bundle JSON, declared attachment length, and media type agreement.
 */
function verifyProvenanceBundleMetadata(options: {
  attachmentName: string;
  contentType: string;
  rawAttachment: JsonRecord;
  bytes: Uint8Array;
  jsonTextLength: number | null;
}): Effect.Effect<ValidatedPublish['provenanceAttachments'][number], RegistryError> {
  const { attachmentName, contentType, rawAttachment, bytes, jsonTextLength } = options;
  const bundle = parseJsonRecord(new TextDecoder().decode(bytes));
  if (bundle === null) {
    return Effect.fail(
      attachmentFailure('sigstore attachment data must be a JSON object', 'E_ATTACHMENT_INVALID'),
    );
  }

  const expectedLength = typeof rawAttachment.length === 'number' ? rawAttachment.length : null;
  const lengthMatches =
    expectedLength === null ||
    expectedLength === bytes.byteLength ||
    (jsonTextLength !== null && expectedLength === jsonTextLength);
  if (!lengthMatches) {
    return Effect.fail(
      attachmentFailure(
        'sigstore attachment length does not match decoded bytes',
        'E_ATTACHMENT_INVALID',
      ),
    );
  }

  if (typeof bundle.mediaType === 'string' && !sameMediaType(bundle.mediaType, contentType)) {
    return Effect.fail(
      attachmentFailure(
        'sigstore attachment content type does not match bundle media type',
        'E_ATTACHMENT_INVALID',
      ),
    );
  }

  return Effect.succeed({
    attachmentName,
    contentType,
    bytes,
    length: bytes.byteLength,
  });
}

/**
 * Builds the 400 failure for an attachment the registry rejects, with the shared `publish_invalid`
 * error name.
 */
function attachmentFailure(reason: string, code: PublishErrorCode): RegistryError {
  return failure(400, 'publish_invalid', reason, code);
}

/**
 * Matches Sigstore bundle media types across npm client generations.
 *
 * Accepts `application/vnd.dev.sigstore.bundle+json` with optional parameters (v0.1/v0.2 style) and
 * `application/vnd.dev.sigstore.bundle.v0.N+json` (v0.3 style, sent by npm 10.9 and later).
 */
const SIGSTORE_BUNDLE_CONTENT_TYPE_PATTERN =
  /^application\/vnd\.dev\.sigstore\.bundle(?:\.v\d+\.\d+)?\+json(?:\s*;.*)?$/i;

/**
 * Checks Sigstore Bundle Content Type for npm publish activation. The predicate keeps compatibility
 * edge cases explicit at the call site.
 */
function isSigstoreBundleContentType(contentType: string): boolean {
  return SIGSTORE_BUNDLE_CONTENT_TYPE_PATTERN.test(contentType);
}

/**
 * Matches every run of whitespace, which media type comparison ignores.
 */
const WHITESPACE_PATTERN = /\s+/g;

/**
 * Compares two Sigstore media type strings ignoring case and whitespace.
 */
function sameMediaType(left: string, right: string): boolean {
  return normalizeMediaType(left) === normalizeMediaType(right);
}

/**
 * Lowercases a media type and drops its whitespace.
 */
function normalizeMediaType(value: string): string {
  return value.replaceAll(WHITESPACE_PATTERN, '').toLowerCase();
}

/**
 * Matches padded standard base64 text: alphabet characters, then up to two `=`.
 */
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Base64 text is padded to a multiple of this many characters.
 */
const BASE64_GROUP_LENGTH = 4;

/**
 * Handles base64 conversion for npm publish activation. Publish and token paths use this when
 * validating npm tarball or token data.
 */
function decodeBase64(value: string): Uint8Array | null {
  try {
    if (!BASE64_PATTERN.test(value) || value.length % BASE64_GROUP_LENGTH !== 0) {
      return null;
    }

    const binary = atob(value);
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

/**
 * Reads trusted spooled content or a previously materialized internal document.
 */
const readTarballContent = Effect.fnUntraced(function* (data: unknown) {
  if (isStoredPublishTarball(data)) {
    return data;
  }

  if (typeof data !== 'string' || data.length === 0) {
    return yield* attachmentFailure('tarball attachment data is required', 'E_ATTACHMENT_INVALID');
  }

  const bytes = decodeBase64(data);
  if (bytes === null || bytes.byteLength === 0) {
    return yield* attachmentFailure('tarball attachment data is invalid', 'E_ATTACHMENT_INVALID');
  }

  return bytes;
});

/**
 * Computes the digest representations for a tarball already in memory.
 */
const digestTarballBytes = Effect.fnUntraced(function* (bytes: Uint8Array) {
  const hashing = yield* Hashing;
  const sha1 = yield* hashing.digestHex('SHA-1', bytes);
  const sha512 = yield* hashing.digest('SHA-512', bytes);
  const sha512Integrity = `sha512-${btoa(String.fromCharCode(...sha512))}`;
  return { sha1, sha512Hex: toHex(sha512), sha512Integrity };
});

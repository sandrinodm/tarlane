import { Result, Schema, SchemaIssue } from 'effect';

import type { ParsedManifestDocument } from './manifest-json.ts';

import { parseDigest } from './digests.ts';
import {
  decodeManifestJsonDocument,
  MAX_MANIFEST_JSON_DEPTH,
  MAX_MANIFEST_JSON_VALUES,
} from './manifest-json.ts';
import { isManifestMediaType } from './media-types.ts';

export { MAX_MANIFEST_JSON_DEPTH, MAX_MANIFEST_JSON_VALUES };

/**
 * Every reason {@link parseManifestPayload} can reject a manifest for.
 */
export const MANIFEST_INVALID_REASONS = [
  'unsupported_media_type',
  'invalid_json',
  'invalid_schema_version',
  'invalid_manifest',
  'too_many_descriptors',
  'invalid_descriptor',
  'invalid_descriptor_digest',
  'invalid_descriptor_urls',
] as const;

/**
 * Why a manifest payload was rejected.
 */
export type ManifestInvalidReason = (typeof MANIFEST_INVALID_REASONS)[number];

/**
 * A manifest payload was rejected. `message` is the text shown to registry clients and `reason` is
 * the machine-readable cause.
 */
export class ManifestInvalid extends Schema.TaggedError<ManifestInvalid>()('ManifestInvalid', {
  /**
   * Why the manifest was rejected.
   */
  reason: Schema.Literals(MANIFEST_INVALID_REASONS),

  /**
   * Client-visible rejection text.
   */
  message: Schema.String,
}) {}

/**
 * One descriptor as stored for a manifest: the blob or manifest it points at and the role it plays
 * in the manifest.
 */
export type ManifestDescriptor = {
  /**
   * Whether the descriptor points at a blob (config, layer or reference) or at a manifest (an index
   * child or the subject).
   */
  targetKind: 'blob' | 'manifest';

  /**
   * Digest of the blob or manifest the descriptor points at.
   */
  targetDigest: string;

  /**
   * Role of the descriptor in its manifest.
   */
  purpose: 'config' | 'layer' | 'subject' | 'reference' | 'manifest';

  /**
   * Index of the descriptor within its list in the manifest.
   */
  position: number;

  /**
   * Descriptor size in bytes: a non-negative safe integer.
   */
  size: number;

  /**
   * Descriptor media type; absent only in Docker manifests that omit it.
   */
  mediaType: string | null;

  /**
   * Artifact type stated by the descriptor, or by the artifact manifest for a subject.
   */
  artifactType: string | null;

  /**
   * JSON text of an index child's `platform` object, or null when it has none.
   */
  platformJson: string | null;

  /**
   * External download URLs declared by the descriptor, when present.
   */
  urls: Array<string> | null;

  /**
   * True for foreign or non-distributable layers that list http(s) `urls` to fetch their bytes
   * from. Such a layer need not exist in the registry. A non-distributable layer without usable
   * `urls` must exist locally.
   */
  external: boolean;
};

/**
 * A parsed manifest: its media type without parameters, its JSON document, and the descriptors it
 * lists.
 */
export type ParsedManifest = {
  /**
   * Media type in lowercase, without parameters such as `charset`.
   */
  mediaType: string;

  /**
   * The parsed manifest document.
   */
  json: unknown;

  /**
   * Descriptors the manifest lists, in manifest order, with the subject last.
   */
  descriptors: Array<ManifestDescriptor>;
};

/**
 * Layer media types whose content is distributed outside the registry.
 */
const EXTERNAL_LAYER_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'application/vnd.docker.image.rootfs.foreign.diff.tar.gzip',
  'application/vnd.docker.image.rootfs.foreign.diff.tar',
  'application/vnd.oci.image.layer.nondistributable.v1.tar',
  'application/vnd.oci.image.layer.nondistributable.v1.tar+gzip',
  'application/vnd.oci.image.layer.nondistributable.v1.tar+zstd',
]);

/**
 * Most layers (plus references) or index children one manifest may list. Every descriptor costs the
 * registry database work at push time, so the count is bounded; real images stay far below it
 * (Docker caps layers at 127).
 */
export const MAX_MANIFEST_DESCRIPTORS = 1024;

/**
 * A descriptor size: a non-negative integer a JavaScript number can hold exactly.
 */
const DescriptorSize = Schema.Number.check(
  Schema.makeFilter(
    (value: number) =>
      (Number.isSafeInteger(value) && value >= 0) || 'must be a non-negative integer',
  ),
);

/**
 * A digest in a supported canonical form.
 */
const DescriptorDigest = Schema.String.check(
  Schema.makeFilter(
    (value: string) => parseDigest(value) !== null || 'must be a canonical sha256 or sha512 digest',
  ),
);

/**
 * A descriptor (OCI image-spec descriptor.md): `digest` and `size` are always required. `mediaType`
 * is required by the OCI specs; Docker's schema 2 does not require it on descriptors, so Docker
 * manifests may omit it.
 */
const descriptorSchema = (requireMediaType: boolean) =>
  Schema.Struct({
    /**
     * Descriptor media type; required by OCI specs and optional on Docker schema 2 descriptors.
     */
    mediaType: requireMediaType
      ? Schema.String.check(Schema.isMinLength(1))
      : Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),

    /**
     * Canonical content digest of the referenced blob or manifest.
     */
    digest: DescriptorDigest,

    /**
     * Byte length of the referenced blob or manifest.
     */
    size: DescriptorSize,

    /**
     * Optional external download URLs for foreign or non-distributable layers.
     */
    urls: Schema.optionalKey(Schema.Array(Schema.String)),

    /**
     * Optional artifact type declared by the descriptor.
     */
    artifactType: Schema.optionalKey(Schema.String),

    /**
     * Optional platform selector object on an index child descriptor.
     */
    platform: Schema.optionalKey(Schema.Unknown),
  });

/**
 * Fields every manifest document may carry besides its descriptors. The body `mediaType` is
 * optional (the specs say SHOULD); the route compares it with the Content-Type when present.
 */
const documentFields = {
  /**
   * Always 2.
   */
  schemaVersion: Schema.Literal(2),

  /**
   * Media type of the document itself, when stated.
   */
  mediaType: Schema.optionalKey(Schema.String),

  /**
   * Artifact type, when stated.
   */
  artifactType: Schema.optionalKey(Schema.String),
};

/**
 * Image manifest (OCI image-spec manifest.md, Docker image manifest v2 schema 2): `config` and
 * `layers` are required (`layers` may be empty).
 */
const imageManifestSchema = (requireMediaType: boolean) => {
  const descriptor = descriptorSchema(requireMediaType);
  return Schema.Struct({
    ...documentFields,

    /**
     * Config blob descriptor required by image manifests.
     */
    config: descriptor,

    /**
     * Ordered layer descriptors referenced by the image manifest.
     */
    layers: Schema.Array(descriptor),

    /**
     * Optional subject manifest descriptor for OCI referrers.
     */
    subject: Schema.optionalKey(descriptorSchema(true)),
  });
};

/**
 * Image index / manifest list: `manifests` is required (and may be empty).
 */
const indexSchema = (requireMediaType: boolean) =>
  Schema.Struct({
    ...documentFields,

    /**
     * Ordered child manifest descriptors in the image index or manifest list.
     */
    manifests: Schema.Array(descriptorSchema(requireMediaType)),

    /**
     * Optional subject manifest descriptor for OCI referrers.
     */
    subject: Schema.optionalKey(descriptorSchema(true)),
  });

/**
 * OCI artifact manifest (image-spec v1.1 release candidates): `artifactType` is required, `blobs`
 * and `subject` are optional.
 */
const artifactManifestSchema = Schema.Struct({
  ...documentFields,

  /**
   * Artifact media type required by OCI artifact manifests.
   */
  artifactType: Schema.String.check(Schema.isMinLength(1)),

  /**
   * Optional blob descriptors attached to the artifact manifest.
   */
  blobs: Schema.optionalKey(Schema.Array(descriptorSchema(true))),

  /**
   * Optional subject manifest descriptor for OCI referrers.
   */
  subject: Schema.optionalKey(descriptorSchema(true)),
});

/**
 * The schema for each accepted manifest media type.
 */
const manifestSchemas = {
  /**
   * OCI image manifest.
   */
  'application/vnd.oci.image.manifest.v1+json': imageManifestSchema(true),

  /**
   * Docker image manifest v2 schema 2.
   */
  'application/vnd.docker.distribution.manifest.v2+json': imageManifestSchema(false),

  /**
   * OCI image index.
   */
  'application/vnd.oci.image.index.v1+json': indexSchema(true),

  /**
   * Docker manifest list.
   */
  'application/vnd.docker.distribution.manifest.list.v2+json': indexSchema(false),

  /**
   * OCI artifact manifest.
   */
  'application/vnd.oci.artifact.manifest.v1+json': artifactManifestSchema,
} as const;

/**
 * Media type of the OCI empty descriptor, which requires an `artifactType`.
 */
const EMPTY_DESCRIPTOR_MEDIA_TYPE = 'application/vnd.oci.empty.v1+json';

/**
 * Formats a schema issue as Standard Schema V1 issues.
 */
const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

/**
 * Field names of a manifest that hold descriptors.
 */
const DESCRIPTOR_FIELD_NAMES: ReadonlySet<string> = new Set([
  'config',
  'layers',
  'manifests',
  'blobs',
  'subject',
]);

/**
 * Matches a descriptor index written as digits, as it appears in a schema issue path.
 */
const DECIMAL_INDEX_PATTERN = /^\d+$/;

/**
 * The rejection for a manifest whose schema version is not 2.
 */
function invalidSchemaVersion(): ManifestInvalid {
  return new ManifestInvalid({
    reason: 'invalid_schema_version',
    message: 'invalid manifest schema version',
  });
}

/**
 * Extracts normalized string path segments from a Standard Schema issue.
 */
function issuePathSegments(
  path: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined,
): Array<string> {
  return (path ?? []).map((segment) => String(typeof segment === 'object' ? segment.key : segment));
}

/**
 * Maps an issue rooted under a descriptor field to its descriptor rejection, or null when the issue
 * belongs to the top-level manifest shape.
 */
function descriptorRejection(
  path: ReadonlyArray<string>,
  where: string,
  message: string,
): ManifestInvalid | null {
  const firstSegment = path[0];
  if (firstSegment === undefined || !DESCRIPTOR_FIELD_NAMES.has(firstSegment)) {
    return null;
  }

  const secondSegment = path[1];
  const isIndexedDescriptor =
    path.length === 2 && secondSegment !== undefined && DECIMAL_INDEX_PATTERN.test(secondSegment);
  const isWholeDescriptor = path.length === 1 || isIndexedDescriptor;
  if (isWholeDescriptor && message !== 'Missing key') {
    return new ManifestInvalid({ reason: 'invalid_descriptor', message: 'invalid descriptor' });
  }

  if (path.length > 1) {
    return new ManifestInvalid({
      reason: 'invalid_descriptor',
      message: `invalid descriptor: ${where}: ${message}`,
    });
  }

  return null;
}

/**
 * Turns the first schema issue into a typed rejection with a client message.
 */
function rejectionFor(issue: SchemaIssue.Issue): ManifestInvalid {
  const [first] = formatIssues(issue).issues;
  const path = issuePathSegments(first?.path);
  const message = first?.message ?? 'invalid manifest';
  if (path.length === 0 || path[0] === 'schemaVersion') {
    return invalidSchemaVersion();
  }

  if (path.at(-1) === 'digest') {
    return new ManifestInvalid({
      reason: 'invalid_descriptor_digest',
      message: 'invalid descriptor digest',
    });
  }

  if (path.includes('urls')) {
    return new ManifestInvalid({
      reason: 'invalid_descriptor_urls',
      message: 'invalid descriptor urls',
    });
  }

  const where = path.join('.');
  return (
    descriptorRejection(path, where, message) ??
    new ManifestInvalid({
      reason: 'invalid_manifest',
      message: `invalid manifest: ${where}: ${message}`,
    })
  );
}

/**
 * Parses a Docker or OCI manifest payload into descriptor metadata.
 *
 * Each media type is decoded with its own schema, which requires the fields the specs require (see
 * the schemas above). Throws a {@link ManifestInvalid} when the manifest is malformed or lists more
 * than {@link MAX_MANIFEST_DESCRIPTORS} layers or index children.
 */
export function parseManifestPayload(mediaType: string, bytes: Uint8Array): ParsedManifest {
  const normalizedMediaType = mediaType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!isManifestMediaType(normalizedMediaType)) {
    throw new ManifestInvalid({
      reason: 'unsupported_media_type',
      message: `unsupported manifest media type: ${mediaType}`,
    });
  }

  const json = parseJsonDocument(bytes);
  assertDescriptorCount(json);

  const manifest = decodeManifest(normalizedMediaType, json);
  assertEmptyDescriptorHasArtifactType(normalizedMediaType, manifest);

  return { mediaType: normalizedMediaType, json, descriptors: describeManifest(manifest, json) };
}

/**
 * Rejects a manifest that lists more than {@link MAX_MANIFEST_DESCRIPTORS} descriptors. Layers,
 * reference blobs and index children count together.
 */
function assertDescriptorCount(json: ParsedManifestDocument): void {
  const listed =
    (Array.isArray(json.manifests) ? json.manifests.length : 0) +
    (Array.isArray(json.layers) ? json.layers.length : 0) +
    (Array.isArray(json.blobs) ? json.blobs.length : 0);
  if (listed > MAX_MANIFEST_DESCRIPTORS) {
    throw new ManifestInvalid({
      reason: 'too_many_descriptors',
      message: `manifest lists ${listed} descriptors; the maximum is ${MAX_MANIFEST_DESCRIPTORS}`,
    });
  }
}

/**
 * Decodes a parsed manifest with the schema for its media type. A schema failure becomes a typed
 * rejection that names the first offending field.
 */
function decodeManifest(
  mediaType: keyof typeof manifestSchemas,
  json: ParsedManifestDocument,
): DecodedManifest {
  const decoded = Schema.decodeUnknownResult(manifestSchemas[mediaType])(json);
  if (Result.isFailure(decoded)) {
    throw rejectionFor(decoded.failure.issue);
  }

  return decoded.success;
}

/**
 * Rejects an OCI image manifest whose config is the empty descriptor but whose `artifactType` is
 * missing or empty. With any other config the spec allows an empty `artifactType`.
 */
function assertEmptyDescriptorHasArtifactType(mediaType: string, manifest: DecodedManifest): void {
  if (
    mediaType === 'application/vnd.oci.image.manifest.v1+json' &&
    manifest.config?.mediaType === EMPTY_DESCRIPTOR_MEDIA_TYPE &&
    (manifest.artifactType === undefined || manifest.artifactType === '')
  ) {
    throw new ManifestInvalid({
      reason: 'invalid_manifest',
      message:
        'invalid manifest: artifactType: required when config.mediaType is the empty descriptor',
    });
  }
}

/**
 * Lists the descriptors of a decoded manifest. An index lists its children. Any other manifest
 * lists its config, layers and reference blobs. The subject, when present, comes last.
 */
function describeManifest(
  manifest: DecodedManifest,
  json: ParsedManifestDocument,
): Array<ManifestDescriptor> {
  const descriptors: Array<ManifestDescriptor> = [];
  if (manifest.manifests !== undefined) {
    for (const [position, descriptor] of manifest.manifests.entries()) {
      descriptors.push(describe(descriptor, 'manifest', 'manifest', position));
    }
  } else {
    if (manifest.config !== undefined) {
      descriptors.push(describe(manifest.config, 'blob', 'config', 0));
    }

    for (const [position, descriptor] of (manifest.layers ?? []).entries()) {
      descriptors.push(describe(descriptor, 'blob', 'layer', position));
    }

    for (const [position, descriptor] of (manifest.blobs ?? []).entries()) {
      descriptors.push(describe(descriptor, 'blob', 'reference', position));
    }
  }

  if (manifest.subject !== undefined) {
    const subject = describe(manifest.subject, 'manifest', 'subject', 0);
    descriptors.push({
      ...subject,
      artifactType:
        typeof json.artifactType === 'string' ? json.artifactType : subject.artifactType,
    });
  }

  return descriptors;
}

/**
 * Returns blob digests referenced by an image manifest.
 */
export function referencedBlobDigests(manifest: ParsedManifest): Array<string> {
  return manifest.descriptors
    .filter((descriptor) => descriptor.targetKind === 'blob')
    .map((descriptor) => descriptor.targetDigest);
}

/**
 * Returns blob digests that must exist locally. Foreign layers served from external URLs are
 * skipped.
 */
export function requiredBlobDigests(manifest: ParsedManifest): Array<string> {
  return manifest.descriptors
    .filter((descriptor) => descriptor.targetKind === 'blob' && !descriptor.external)
    .map((descriptor) => descriptor.targetDigest);
}

/**
 * Returns the subject digest for an OCI artifact manifest, when present.
 */
export function subjectDigest(manifest: ParsedManifest): string | null {
  return (
    manifest.descriptors.find((descriptor) => descriptor.purpose === 'subject')?.targetDigest ??
    null
  );
}

/**
 * Returns the config blob digest for an image manifest, when present.
 */
export function configDigest(manifest: ParsedManifest): string | null {
  return (
    manifest.descriptors.find((descriptor) => descriptor.purpose === 'config')?.targetDigest ?? null
  );
}

/**
 * A manifest as its schema decodes it. Only the fields the parser reads are listed.
 */
type DecodedManifest = {
  /**
   * Config descriptor of an image manifest, when present.
   */
  config?: DecodedDescriptor;

  /**
   * Layer descriptors of an image manifest, when present.
   */
  layers?: ReadonlyArray<DecodedDescriptor>;

  /**
   * Child manifests of an index, when present.
   */
  manifests?: ReadonlyArray<DecodedDescriptor>;

  /**
   * Blob references of an artifact manifest, when present.
   */
  blobs?: ReadonlyArray<DecodedDescriptor>;

  /**
   * Subject descriptor, when the manifest names one.
   */
  subject?: DecodedDescriptor;

  /**
   * Artifact type of an artifact manifest, when stated.
   */
  artifactType?: string;
};

/**
 * A descriptor as decoded by {@link descriptorSchema}.
 */
type DecodedDescriptor = {
  /**
   * Media type, absent only in Docker manifests that omit it.
   */
  readonly mediaType?: string;

  /**
   * Canonical digest.
   */
  readonly digest: string;

  /**
   * Size in bytes.
   */
  readonly size: number;

  /**
   * Download URLs, when listed.
   */
  readonly urls?: ReadonlyArray<string>;

  /**
   * Artifact type, when listed.
   */
  readonly artifactType?: string;

  /**
   * Platform object of an index child, when listed.
   */
  readonly platform?: unknown;
};

/**
 * Turns a decoded descriptor into the stored descriptor row shape.
 *
 * A non-distributable layer is external, and so need not exist locally, only when it lists at least
 * one URL and all of them are http(s). Without `urls` (the field is optional) it must exist in the
 * registry like any other layer.
 */
function describe(
  descriptor: DecodedDescriptor,
  targetKind: 'blob' | 'manifest',
  purpose: ManifestDescriptor['purpose'],
  position: number,
): ManifestDescriptor {
  const urls = descriptor.urls === undefined ? null : [...descriptor.urls];
  const mediaType = descriptor.mediaType ?? null;
  const external =
    purpose === 'layer' &&
    mediaType !== null &&
    EXTERNAL_LAYER_MEDIA_TYPES.has(mediaType) &&
    urls !== null &&
    urls.length > 0 &&
    urls.every(isHttpUrl);
  return {
    targetKind,
    targetDigest: descriptor.digest,
    purpose,
    position,
    size: descriptor.size,
    mediaType,
    artifactType: descriptor.artifactType ?? null,
    platformJson:
      descriptor.platform !== undefined && descriptor.platform !== null
        ? JSON.stringify(descriptor.platform)
        : null,
    urls,
    external,
  };
}

/**
 * Parses UTF-8 JSON under structural limits and requires a root object with `schemaVersion === 2`.
 */
function parseJsonDocument(bytes: Uint8Array): ParsedManifestDocument {
  const decoded = decodeManifestJsonDocument(bytes);
  if (Result.isFailure(decoded)) {
    throw new ManifestInvalid({ reason: decoded.failure.reason, message: decoded.failure.message });
  }

  return decoded.success;
}

/**
 * Whether a string parses as a URL with an http or https scheme.
 */
function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

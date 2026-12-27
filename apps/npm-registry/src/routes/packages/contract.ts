import { Schema } from 'effect';

import { UriString } from '../../api/formats.ts';
import { PackageAccessFields } from './requests.ts';

/**
 * Open-ended object: the documented fields plus any others the document carries.
 */
const Loose = <const Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)]);

/**
 * A person entry on a packument (maintainer, author).
 */
const Person = Schema.Struct({
  /**
   * Display name of the package maintainer or author.
   */
  name: Schema.optionalKey(Schema.String),

  /**
   * Contact email address of the person entry.
   */
  email: Schema.optionalKey(Schema.String),

  /**
   * Homepage or profile URL of the person entry.
   */
  url: Schema.optionalKey(Schema.String),
}).annotate({ identifier: 'Person' });

/**
 * Distribution metadata of one published version. Open: publishers and the registry add fields such
 * as `fileCount`, `unpackedSize` and `signatures`.
 */
const Dist = Loose({
  /**
   * Absolute URL where the version tarball can be downloaded.
   */
  tarball: UriString.annotate({ description: 'Absolute tarball URL.' }),

  /**
   * Hex-encoded SHA-1 digest of the tarball bytes.
   */
  shasum: Schema.optionalKey(Schema.String),

  /**
   * Subresource Integrity digest (typically SHA-512) of the tarball bytes.
   */
  integrity: Schema.optionalKey(Schema.String),
}).annotate({ identifier: 'Dist' });

/**
 * One version manifest. Version documents are open: any other package.json field the publisher sent
 * is kept.
 */
export const VersionManifest = Loose({
  /**
   * Package name declared in `package.json`.
   */
  name: Schema.String,

  /**
   * Semver version string declared in `package.json`.
   */
  version: Schema.String,

  /**
   * Distribution metadata pointing to the version tarball and digests.
   */
  dist: Schema.optionalKey(Dist),
}).annotate({ identifier: 'VersionManifest' });

/**
 * Full packument returned by `GET /:package`.
 */
export const FullPackument = Schema.Struct({
  /**
   * CouchDB-compatible document identifier matching the package name.
   */
  _id: Schema.String,

  /**
   * Monotonic metadata revision token used for optimistic concurrency.
   */
  _rev: Schema.String,

  /**
   * Canonical package name.
   */
  name: Schema.String,

  /**
   * Short package summary copied from the latest manifest.
   */
  description: Schema.optionalKey(Schema.String),

  /**
   * Map from dist-tag names (such as `latest`) to published version strings.
   */
  'dist-tags': Schema.Record(Schema.String, Schema.String),

  /**
   * Map from published version strings to their full version manifests.
   */
  versions: Schema.Record(Schema.String, VersionManifest),

  /**
   * Map of lifecycle timestamps (`created`, `modified`, and per-version publish times).
   */
  time: Schema.Record(Schema.String, Schema.String),

  /**
   * Maintainers listed on the packument.
   */
  maintainers: Schema.optionalKey(Schema.Array(Person)),

  /**
   * Package author metadata as declared in `package.json`.
   */
  author: Schema.optionalKey(Schema.Unknown),

  /**
   * Package README markdown or plain-text contents.
   */
  readme: Schema.optionalKey(Schema.String),

  /**
   * Original filename of the package README.
   */
  readmeFilename: Schema.optionalKey(Schema.String),

  /**
   * Project homepage URL declared by the package.
   */
  homepage: Schema.optionalKey(Schema.String),

  /**
   * Repository descriptor string or object from `package.json`.
   */
  repository: Schema.optionalKey(Schema.Unknown),

  /**
   * Discovery keywords associated with the package.
   */
  keywords: Schema.optionalKey(Schema.Array(Schema.String)),

  /**
   * SPDX license expression or string declared by the package.
   */
  license: Schema.optionalKey(Schema.String),
}).annotate({ identifier: 'FullPackument' });

/**
 * Abbreviated packument served for `application/vnd.npm.install-v1+json`.
 */
export const AbbreviatedPackument = Schema.Struct({
  /**
   * Canonical package name.
   */
  name: Schema.String,

  /**
   * ISO timestamp when the packument was last modified.
   */
  modified: Schema.String,

  /**
   * Map from dist-tag names to published version strings.
   */
  'dist-tags': Schema.Record(Schema.String, Schema.String),

  /**
   * Per-version publish timestamp map preserved for release-age clients.
   */
  time: Schema.Record(Schema.String, Schema.String),

  /**
   * Map from published version strings to abbreviated version manifests.
   */
  versions: Schema.Record(Schema.String, VersionManifest),
}).annotate({ identifier: 'AbbreviatedPackument' });

/**
 * One base64 attachment of a publish document (tarball or provenance bundle).
 */
const PublishAttachment = Loose({
  /**
   * MIME content type of the uploaded attachment.
   */
  content_type: Schema.optionalKey(Schema.String),

  /**
   * Base64-encoded binary payload of the attachment.
   */
  data: Schema.String,

  /**
   * Decoded byte length declared by the client.
   */
  length: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: 'PublishAttachment' });

/**
 * Publish document sent by `npm publish`.
 */
export const PublishDocument = Loose({
  /**
   * Document identifier matching the target package name.
   */
  _id: Schema.String,

  /**
   * Package name being published.
   */
  name: Schema.String,

  /**
   * Requested initial package visibility (`public` or `restricted`).
   */
  access: Schema.optionalKey(Schema.Literals(['public', 'restricted'])),

  /**
   * Map containing the single new version manifest being published.
   */
  versions: Schema.Record(Schema.String, VersionManifest),

  /**
   * Base64-encoded tarball and optional provenance attachments keyed by filename.
   */
  _attachments: Schema.Record(Schema.String, PublishAttachment),

  /**
   * Dist-tag assignments applied by the publish request.
   */
  'dist-tags': Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),

  /**
   * Optional README text included with the publish payload.
   */
  readme: Schema.optionalKey(Schema.String),

  /**
   * Optional README filename included with the publish payload.
   */
  readmeFilename: Schema.optionalKey(Schema.String),
}).annotate({ identifier: 'PublishDocument' });

/**
 * Successful publish response.
 */
export const PublishSuccess = Schema.Struct({
  /**
   * Constant confirmation flag returned after activation succeeds.
   */
  success: Schema.Literal(true),
}).annotate({
  identifier: 'PublishSuccess',
});

/**
 * Body of `POST /-/package/:package/access`: the settings of the schema the handler decodes with
 * (`PackageAccessRequest`), at least one of which is required. Open, because the handler ignores
 * any other key.
 */
export const PackageAccessBody = Schema.StructWithRest(Schema.Struct(PackageAccessFields), [
  Schema.Record(Schema.String, Schema.Unknown),
]).annotate({ identifier: 'PackageAccessBody' });

/**
 * Visibility of a package: whether it is public, plus each scope or name entry.
 */
export const PackageVisibilityResponse = Loose({
  /**
   * Whether the package is publicly readable without authentication.
   */
  public: Schema.Boolean,
}).annotate({
  identifier: 'PackageVisibilityResponse',
  description:
    'Whether the package is public, plus one entry per package name or scope that maps it to ' +
    '`public` or `private`.',
});

/**
 * Dist-tag map of a package.
 */
export const DistTagsResponse = Schema.Record(Schema.String, Schema.String).annotate({
  identifier: 'DistTagsResponse',
});

/**
 * Response of the unpublish and dist-tag mutations.
 */
export const MutationResponse = Schema.Record(Schema.String, Schema.Unknown).annotate({
  identifier: 'MutationResponse',
});

/**
 * Deprecation or unpublish document: a packument-shaped body of the versions to change.
 */
export const MetadataUpdateDocument = Loose({
  /**
   * Updated version map sent during deprecation or unpublish operations.
   */
  versions: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
}).annotate({ identifier: 'MetadataUpdateDocument' });

import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Version-specific package metadata.
 *
 * Each row represents one immutable npm package version plus mutable registry state such as
 * publishing status or deprecation text.
 */
export const packageVersions = table(
  'npm_package_versions',
  {
    /**
     * Package owning this version.
     *
     * Cascading deletes keep orphaned version metadata out of the registry when a package record is
     * removed.
     */
    packageName: Schema.String,

    /**
     * Semver version string exactly as accepted from the manifest.
     *
     * The registry treats `(packageName, version)` as the immutable identity for tarballs,
     * manifests, and dist-tags.
     */
    version: Schema.String,

    /**
     * Publication lifecycle state.
     *
     * New rows start as `publishing` so tarball upload, R2 persistence, and metadata activation can
     * be coordinated safely.
     */
    status: Schema.Literals(['publishing', 'active', 'failed', 'yanked']),

    /**
     * Full npm manifest JSON for this version.
     *
     * This stores the registry-normalized manifest used for package metadata responses and install
     * resolution.
     */
    manifestJson: Schema.String,

    /**
     * Abbreviated manifest JSON for install metadata responses.
     *
     * Npm clients use abbreviated manifests heavily, so keeping this materialized avoids rebuilding
     * it on every metadata request.
     */
    abbreviatedManifestJson: Schema.String,

    /**
     * Summary subset of manifest fields used by package detail pages.
     *
     * This stores version-scoped display metadata without requiring consumers to parse the full
     * manifest for common overview fields.
     */
    manifestSummaryJson: Schema.String,

    /**
     * Version-level description from the manifest.
     *
     * Keeping this next to the version supports search indexing and historical metadata even if
     * package-level description later changes.
     */
    description: Schema.NullOr(Schema.String),

    /**
     * JSON array of keywords for this specific version.
     *
     * Version-level keyword history can feed search ranking and metadata diff tools.
     */
    keywordsJson: Schema.String,

    /**
     * JSON object containing production dependencies.
     *
     * The registry stores dependency maps as JSON text so npm-compatible version documents can be
     * reconstructed without a join table per dependency.
     */
    dependenciesJson: Schema.String,

    /**
     * JSON object containing development dependencies.
     *
     * These are retained for manifest fidelity even though npm install clients usually do not need
     * them for dependency resolution.
     */
    devDependenciesJson: Schema.String,

    /**
     * JSON object containing peer dependencies.
     *
     * Peer dependency metadata affects install planning and warnings in npm clients, so it must be
     * preserved exactly.
     */
    peerDependenciesJson: Schema.String,

    /**
     * JSON object containing optional dependencies.
     *
     * Optional dependency metadata is separate because npm clients apply different failure
     * semantics to these dependencies.
     */
    optionalDependenciesJson: Schema.String,

    /**
     * Version-level license value.
     *
     * This may differ across versions, so it is stored independently from the package-level
     * convenience field.
     */
    license: Schema.NullOr(Schema.String),

    /**
     * Git commit SHA reported by the publisher.
     *
     * This supports provenance, audit, and links back to source control.
     */
    gitHead: Schema.NullOr(Schema.String),

    /**
     * JSON-encoded npm user metadata for the publisher.
     *
     * This preserves npm-compatible metadata while real authorization remains tied to token rows.
     */
    npmUserJson: Schema.NullOr(Schema.String),

    /**
     * Base64 DER ECDSA registry signature over `<name>@<version>:<integrity>`.
     */
    registrySignature: Schema.NullOr(Schema.String),

    /**
     * Key id (`SHA256:<base64>`) of the key that produced `registrySignature`.
     */
    registrySignatureKeyId: Schema.NullOr(Schema.String),

    /**
     * Deprecation message for this version.
     *
     * A non-null value marks the version as deprecated and is shown to npm clients during install
     * or metadata inspection.
     */
    deprecated: Schema.NullOr(Schema.String),

    /**
     * Token that published this version.
     *
     * The value is set to null if the token is deleted so historical package metadata can remain
     * available.
     */
    publishedByTokenId: Schema.NullOr(Schema.String),

    /**
     * Publish attempt associated with this version.
     *
     * This links a version row back to the write transaction record used to track partial uploads
     * and failures.
     */
    publishAttemptId: Schema.NullOr(Schema.String),

    /**
     * Unix timestamp for when the version row was first created.
     *
     * This may be earlier than activation when a publish is staged before R2 upload and metadata
     * publication complete.
     */
    createdAt: Schema.Int,

    /**
     * Unix timestamp for when the version became installable.
     *
     * Null means the version has not reached the `active` state.
     */
    activatedAt: Schema.NullOr(Schema.Int),

    /**
     * Unix timestamp for when publishing failed.
     *
     * This is only populated for failed publish attempts that created a version row before
     * encountering an error.
     */
    failedAt: Schema.NullOr(Schema.Int),

    /**
     * Human-readable failure reason for failed publish state.
     *
     * This is intended for operator diagnostics rather than direct npm client compatibility output.
     */
    failureReason: Schema.NullOr(Schema.String),

    /**
     * R2 object key for the README extracted from this version package.
     *
     * Null means no README object is available for the version.
     */
    readmeR2Key: Schema.NullOr(Schema.String),

    /**
     * Original README filename from the package archive.
     */
    readmeFilename: Schema.NullOr(Schema.String),

    /**
     * Content type recorded for the README object.
     */
    readmeContentType: Schema.NullOr(Schema.String),

    /**
     * Byte length of the stored README object.
     */
    readmeLength: Schema.NullOr(Schema.Int),
  },
  [
    'status',
    'manifestSummaryJson',
    'keywordsJson',
    'dependenciesJson',
    'devDependenciesJson',
    'peerDependenciesJson',
    'optionalDependenciesJson',
    'createdAt',
  ],
);

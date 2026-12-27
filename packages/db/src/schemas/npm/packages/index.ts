import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Canonical package metadata stored at the package-name level.
 *
 * This table is the source of truth for registry document responses such as `GET /:package`, where
 * npm clients expect package-wide fields, dist-tags, and version summaries to be assembled into one
 * metadata document.
 */
export const packages = table(
  'npm_packages',
  {
    /**
     * Exact npm package name, including scope when present.
     *
     * This is the stable identity used by package versions, dist-tags, attachments, trusted
     * publishers, and search rows.
     */
    name: Schema.String,

    /**
     * Case-normalized lookup key for package-name comparisons.
     *
     * Npm package names are effectively case-insensitive for registry lookup, so this unique value
     * prevents differently-cased duplicates.
     */
    normalizedName: Schema.String,

    /**
     * Optional npm scope extracted from scoped names such as `@scope/pkg`.
     *
     * This supports scope-level authorization, admin views, and efficient package grouping without
     * reparsing package names.
     */
    scope: Schema.NullOr(Schema.String),

    /**
     * Optional owning organization for scoped npm packages.
     *
     * The relationship is nullable because unscoped packages have no organization, and scoped
     * packages can exist without one.
     */
    organizationId: Schema.NullOr(Schema.String),

    /**
     * Package visibility mode.
     *
     * `public` packages can be read without authentication, while `private` packages require token
     * authorization. New packages default to `private`.
     */
    visibility: Schema.Literals(['public', 'private']),

    /**
     * Boolean flag; `1` while `visibility` is only the default of a staging placeholder, which the
     * first version decides. A trigger clears it whenever `visibility` is written.
     */
    visibilityPending: Schema.Int,

    /**
     * Package-level description shown in npm metadata and search responses.
     *
     * This is duplicated from the latest manifest when available so common metadata views do not
     * need to inspect every version row.
     */
    description: Schema.NullOr(Schema.String),

    /**
     * Inline README content when small enough to keep in D1.
     *
     * The migration caps this field at 256 KiB so large package READMEs can be moved to R2 without
     * making metadata reads expensive.
     */
    readme: Schema.NullOr(Schema.String),

    /**
     * R2 object key for README content too large or unsuitable for D1.
     *
     * Keeping the key here lets metadata endpoints decide whether to hydrate README content from R2
     * or return the inline value.
     */
    readmeR2Key: Schema.NullOr(Schema.String),

    /**
     * Original README filename from the published package.
     *
     * This preserves source context for README rendering decisions, MIME inference, or
     * compatibility metadata.
     */
    readmeFilename: Schema.NullOr(Schema.String),

    /**
     * Package homepage URL copied from npm manifest metadata.
     *
     * It is intentionally nullable because many private/internal packages do not publish a
     * homepage.
     */
    homepage: Schema.NullOr(Schema.String),

    /**
     * JSON-encoded `repository` manifest field.
     *
     * Npm allows repository metadata to appear as either an object or shorthand forms, so D1 stores
     * the raw normalized JSON text instead of overfitting.
     */
    repositoryJson: Schema.NullOr(Schema.String),

    /**
     * JSON array of package keywords.
     *
     * This defaults to an empty array and is validated as JSON so search indexing can rely on a
     * parseable value.
     */
    keywordsJson: Schema.String,

    /**
     * SPDX license string or package-provided license expression.
     *
     * The registry stores this as text because npm manifests may contain legacy or non-standard
     * license values.
     */
    license: Schema.NullOr(Schema.String),

    /**
     * JSON-encoded package author metadata.
     *
     * The value may represent either structured author data or a normalized string form depending
     * on how the manifest was published.
     */
    authorJson: Schema.NullOr(Schema.String),

    /**
     * JSON array of maintainers for npm-compatible package documents.
     *
     * Maintainers are stored as compatibility metadata only; authorization is modeled separately
     * through tokens and token scopes.
     */
    maintainersJson: Schema.String,

    /**
     * Version currently assigned to the `latest` dist-tag.
     *
     * This denormalized value speeds common metadata reads while `dist_tags` remains the
     * authoritative tag map.
     */
    latestVersion: Schema.NullOr(Schema.String),

    /**
     * Set by `npm access set mfa=publish|automation`. Without interactive 2FA this restricts
     * publishing to trusted publishing sessions.
     */
    publishRequiresTfa: Schema.Int,

    /**
     * Set by `npm access set mfa=automation`: automation tokens may still publish while
     * `publishRequiresTfa` is on.
     */
    automationTokenOverridesTfa: Schema.Int,

    /**
     * Opaque metadata revision used for npm-style caching semantics.
     *
     * Metadata routes expose this as an ETag-like value and update it whenever package-level
     * metadata changes.
     */
    metadataRev: Schema.String,

    /**
     * Npm hook event (for example `package:publish`) describing the mutation that produced
     * `changeEventRev`. Null means a generic `package:change`.
     */
    changeEvent: Schema.NullOr(Schema.String),

    /**
     * JSON object with the npm `change` keys (such as `version` or `dist-tag`) for `changeEvent`.
     */
    changeJson: Schema.NullOr(Schema.String),

    /**
     * Metadata revision `changeEvent` and `changeJson` belong to. The change feed only copies them
     * when this equals `metadataRev`.
     */
    changeEventRev: Schema.NullOr(Schema.String),

    /**
     * Unix timestamp for when the package record was created.
     *
     * D1 stores timestamps as integers to keep ordering and comparisons simple in Workers without
     * timezone conversion.
     */
    createdAt: Schema.Int,

    /**
     * Unix timestamp for the most recent package-level metadata change.
     *
     * Metadata endpoints and replication-style feeds can use this value for sorting and incremental
     * scans.
     */
    updatedAt: Schema.Int,
  },
  [
    'visibility',
    'visibilityPending',
    'keywordsJson',
    'maintainersJson',
    'publishRequiresTfa',
    'automationTokenOverridesTfa',
    'metadataRev',
    'createdAt',
    'updatedAt',
  ],
);

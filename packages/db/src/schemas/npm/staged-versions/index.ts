import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Package versions staged with `npm publish --stage` for maintainer approval.
 *
 * The validated publish document and tarball stay in R2 until a maintainer approves the version,
 * which runs the normal publish activation, or deletes it.
 */
export const stagedVersions = table(
  'npm_staged_versions',
  {
    /**
     * Stable staged version identifier returned to npm as `stageId`.
     */
    id: Schema.String,

    /**
     * Package the version is staged for. The package may not exist yet.
     */
    packageName: Schema.String,

    /**
     * Exact semver version waiting for approval.
     */
    version: Schema.String,

    /**
     * Dist-tag the version receives when it is approved.
     */
    tag: Schema.String,

    /**
     * Access level requested by the publisher, in npm's public/private terms.
     */
    access: Schema.Literals(['public', 'private']),

    /**
     * SHA-1 of the staged tarball, as npm's `dist.shasum` reports it.
     */
    shasum: Schema.String,

    /**
     * R2 key of the stored publish document.
     */
    documentR2Key: Schema.String,

    /**
     * R2 key of the staged tarball, served for review before approval.
     */
    tarballR2Key: Schema.String,

    /**
     * Token that staged the version; kept null when that token is deleted.
     */
    stagedByTokenId: Schema.NullOr(Schema.String),

    /**
     * Token label recorded as the staging actor.
     */
    actorLabel: Schema.NullOr(Schema.String),

    /**
     * Whether a person or a trusted publishing session staged the version.
     */
    actorType: Schema.Literals(['user', 'automation']),

    /**
     * Unix timestamp when the version was staged.
     */
    createdAt: Schema.Int,
  },
  ['createdAt'],
);

import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Npm dist-tag mapping for package aliases such as `latest`.
 *
 * Dist-tags are mutable pointers to package versions and are kept separate from version rows so tag
 * updates do not rewrite immutable version metadata.
 */
export const distTags = table(
  'npm_dist_tags',
  {
    /**
     * Package owning the dist-tag.
     *
     * Tags are scoped to a package and removed if that package is deleted.
     */
    packageName: Schema.String,

    /**
     * Dist-tag name, such as `latest`, `next`, or `beta`.
     *
     * Npm clients resolve these labels to concrete versions during install.
     */
    tag: Schema.String,

    /**
     * Version currently targeted by this tag.
     *
     * A composite foreign key ensures the tag points at a version belonging to the same package.
     */
    version: Schema.String,

    /**
     * Unix timestamp for when the tag was first created.
     *
     * This is useful for audit trails and tag history endpoints.
     */
    createdAt: Schema.Int,

    /**
     * Unix timestamp for when the tag target last changed.
     *
     * Metadata revision updates can use this timestamp to invalidate package document caches.
     */
    updatedAt: Schema.Int,
  },
  ['createdAt', 'updatedAt'],
);

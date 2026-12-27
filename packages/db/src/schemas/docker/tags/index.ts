import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Mutable Docker tag pointers.
 */
export const dockerTags = table(
  'docker_tags',
  {
    /**
     * Repository owning the tag.
     */
    repositoryName: Schema.String,

    /**
     * Docker tag name, such as `latest`.
     */
    tag: Schema.String,

    /**
     * Target manifest digest in the same repository.
     */
    manifestDigest: Schema.String,

    /**
     * Unix timestamp for tag creation.
     */
    createdAt: Schema.Int,

    /**
     * Unix timestamp for the most recent tag target change.
     */
    updatedAt: Schema.Int,
  },
  ['createdAt', 'updatedAt'],
);

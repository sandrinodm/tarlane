import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Docker/OCI repository metadata.
 *
 * Repository names are stored in normalized lower-case form because Docker clients address
 * repositories by path, not by separate package identifiers.
 */
export const dockerRepositories = table(
  'docker_repositories',
  {
    /**
     * Canonical repository path, such as `team/api` or `library/alpine`.
     */
    name: Schema.String,

    /**
     * Lower-case lookup key used to reject casing or normalization drift.
     */
    normalizedName: Schema.String,

    /**
     * First path component, when the repository belongs to an organization or namespace.
     */
    namespace: Schema.NullOr(Schema.String),

    /**
     * Repository visibility. Private is the conservative default for internal registries.
     */
    visibility: Schema.Literals(['public', 'private']),

    /**
     * Optional dashboard description.
     */
    description: Schema.NullOr(Schema.String),

    /**
     * Unix timestamp for repository creation.
     */
    createdAt: Schema.Int,

    /**
     * Unix timestamp for the most recent repository metadata update.
     */
    updatedAt: Schema.Int,
  },
  ['visibility', 'createdAt', 'updatedAt'],
);

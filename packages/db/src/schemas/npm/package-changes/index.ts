import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * CouchDB-style change feed for npm packages.
 *
 * D1 triggers on `npm_packages` append one row for every metadata revision, so publishes,
 * unpublishes, dist-tag moves, and deletions all appear here without each mutation path having to
 * remember to write a change.
 */
export const packageChanges = table(
  'npm_package_changes',
  {
    /**
     * Monotonic sequence number returned to `/_changes` clients as `seq`.
     */
    seq: Schema.Int,

    /**
     * Package whose metadata changed.
     */
    packageName: Schema.String,

    /**
     * Package metadata revision after the change.
     */
    metadataRev: Schema.String,

    /**
     * Npm hook event recorded by the mutation, or null for `package:change`.
     */
    changeEvent: Schema.NullOr(Schema.String),

    /**
     * JSON object with the npm `change` keys for `changeEvent`.
     */
    changeJson: Schema.NullOr(Schema.String),

    /**
     * Whether the package row was deleted (purged).
     */
    deleted: Schema.Int,

    /**
     * Unix timestamp for when the change was recorded.
     */
    createdAt: Schema.Int,
  },
  ['seq', 'deleted', 'createdAt'],
);

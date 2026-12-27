import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Name of the CHECK constraint on `docker_publication_guards`.
 */
export const DOCKER_MANIFEST_REFERENCES_CONSTRAINT = 'docker_manifest_references_present';

/**
 * Always-empty table whose CHECK rejects every row: an abort primitive for the Docker manifest
 * publication batch.
 *
 * A batch statement that selects a row only when a reference is missing, such as `INSERT INTO
 * docker_publication_guards (reference) SELECT ... WHERE <reference missing>`, fails with the
 * constraint name {@link DOCKER_MANIFEST_REFERENCES_CONSTRAINT} when a referenced blob or child
 * manifest is gone, and D1 rolls the whole batch back. Otherwise it inserts nothing.
 */
export const dockerPublicationGuards = table(
  'docker_publication_guards',
  {
    /**
     * Which kind of reference was missing (`blobs` or `manifests`). Never stored.
     */
    reference: Schema.String,
  },
  [],
);

/**
 * Always-empty abort table for a missing or cleanup-claimed object intent.
 */
export const dockerObjectPublicationGuards = table(
  'docker_object_publication_guards',
  {
    /**
     * Rejected sentinel, never stored.
     */
    intent: Schema.Int,
  },
  [],
);

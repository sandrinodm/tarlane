import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Docker/OCI manifests stored per repository.
 */
export const dockerManifests = table(
  'docker_manifests',
  {
    /**
     * Repository owning this manifest reference.
     */
    repositoryName: Schema.String,

    /**
     * Canonical manifest digest: `sha256:<64 hex>` or `sha512:<128 hex>`.
     */
    digest: Schema.String,

    /**
     * Manifest or index media type.
     */
    mediaType: Schema.String,

    /**
     * Manifest byte size.
     */
    size: Schema.Int,

    /**
     * Full manifest JSON body.
     */
    manifestJson: Schema.String,

    /**
     * R2 object key containing the manifest body.
     */
    r2Key: Schema.String,

    /**
     * Credential that pushed this manifest.
     */
    pushedByCredentialId: Schema.NullOr(Schema.String),

    /**
     * Push attempt that activated this manifest.
     */
    pushAttemptId: Schema.NullOr(Schema.String),

    /**
     * Unix timestamp for manifest creation.
     */
    createdAt: Schema.Int,

    /**
     * Unix timestamp for the most recent successful manifest pull.
     */
    lastPulledAt: Schema.NullOr(Schema.Int),

    /**
     * Unix timestamp for soft deletion.
     */
    deletedAt: Schema.NullOr(Schema.Int),
  },
  ['createdAt'],
);

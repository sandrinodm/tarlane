import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Descriptor links from a Docker manifest to blob or child-manifest digests.
 */
export const dockerManifestDescriptors = table(
  'docker_manifest_descriptors',
  {
    /**
     * Repository owning the source manifest.
     */
    repositoryName: Schema.String,

    /**
     * Source manifest digest containing the descriptor.
     */
    manifestDigest: Schema.String,

    /**
     * Descriptor target category.
     */
    targetKind: Schema.Literals(['blob', 'manifest']),

    /**
     * Descriptor target digest.
     */
    targetDigest: Schema.String,

    /**
     * Descriptor role inside the manifest or index.
     */
    purpose: Schema.Literals(['config', 'layer', 'subject', 'reference', 'manifest']),

    /**
     * Descriptor order within the manifest or index.
     */
    position: Schema.Int,

    /**
     * Descriptor size in bytes, when present in the manifest.
     */
    size: Schema.NullOr(Schema.Int),

    /**
     * Descriptor media type, when present in the manifest.
     */
    mediaType: Schema.NullOr(Schema.String),

    /**
     * OCI artifact type, when present on descriptors or referrers.
     */
    artifactType: Schema.NullOr(Schema.String),

    /**
     * JSON platform object for child manifest descriptors in image indexes.
     */
    platformJson: Schema.NullOr(Schema.String),

    /**
     * Unix timestamp for link creation.
     */
    createdAt: Schema.Int,
  },
  ['purpose', 'position', 'createdAt'],
);
